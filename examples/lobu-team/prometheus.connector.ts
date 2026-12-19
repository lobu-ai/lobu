import {
  ConnectorRuntime,
  type QueryContext,
  type QueryResult,
  type RuntimeConnectorDefinition,
} from "@lobu/connector-sdk";

interface PrometheusConfig {
  PROMETHEUS_URL: string;
}

type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

type JsonObject = Record<string, unknown>;

const MAX_QUERY_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 500;
const MAX_OFFSET = 10_000;

function invalid(message: string): never {
  throw Object.assign(new Error(message), { status: 400 });
}

function exceptionMessage(value: unknown): string {
  return String(value ?? "")
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, 300);
}

function validateBaseUrl(raw: unknown): URL {
  if (typeof raw !== "string" || !raw.trim())
    invalid("PROMETHEUS_URL is required");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    invalid("PROMETHEUS_URL must be an HTTPS origin");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    invalid("PROMETHEUS_URL must be an HTTPS origin");
  return new URL(url.origin);
}

function isoTime(raw: unknown): string {
  const n = Number(raw);
  if (!Number.isFinite(n)) return String(raw ?? "");
  const date = new Date(n * 1000);
  return Number.isFinite(date.getTime())
    ? date.toISOString()
    : String(raw ?? "");
}

function scalarValue(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const n = Number(raw);
  return Number.isFinite(n) ? n : raw;
}

function metricLabel(metric: unknown): JsonObject {
  if (!metric || typeof metric !== "object" || Array.isArray(metric)) return {};
  const source = metric as JsonObject;
  const labels: JsonObject = Object.create(null);
  for (const key of Object.keys(source).sort()) {
    if (key === "timestamp" || key === "value") continue;
    const value = source[key];
    if (typeof value === "string") labels[key] = value;
  }
  for (const key of ["timestamp", "value"]) {
    const value = source[key];
    if (!Object.hasOwn(source, key) || typeof value !== "string") continue;
    let column = `label_${key}`;
    while (Object.hasOwn(labels, column)) column = `label_${column}`;
    labels[column] = value;
  }
  return labels;
}

function sampleRow(
  metric: unknown,
  timestamp: unknown,
  rawValue: unknown,
  numeric = true
): JsonObject {
  return {
    ...metricLabel(metric),
    timestamp: isoTime(timestamp),
    value: numeric ? scalarValue(rawValue) : rawValue,
  };
}

function validateTime(value: unknown, name: string): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0)
      invalid(`${name} must be a non-negative epoch or RFC3339 time`);
    return String(value);
  }
  if (typeof value === "string" && value.trim() && value.length <= 64) {
    return value.trim();
  }
  invalid(`${name} must be a non-negative epoch or RFC3339 time`);
}

function validateStep(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0)
      invalid("step must be a positive duration or number of seconds");
    return String(value);
  }
  if (
    typeof value === "string" &&
    /^\d+(?:\.\d+)?(?:ms|s|m|h|d|w|y)?$/.test(value.trim()) &&
    Number(value.trim().match(/^\d+(?:\.\d+)?/)![0]) > 0
  )
    return value.trim();
  invalid("step must be a positive duration or number of seconds");
}

interface ParsedQuery {
  endpoint: "query" | "query_range";
  form: URLSearchParams;
}

function parseQuery(raw: string): ParsedQuery {
  if (typeof raw !== "string" || !raw.trim())
    invalid("PromQL query must not be empty");
  const text = raw.trim();
  if (new TextEncoder().encode(text).length > MAX_QUERY_BYTES)
    invalid("PromQL query exceeds 8192 UTF-8 bytes");

  let envelope: JsonObject | null = null;
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as JsonObject).query === "string"
      )
        envelope = parsed as JsonObject;
    } catch {
      // A PromQL selector such as {job="node-exporter"} is not JSON.
    }
  }

  if (!envelope) {
    return {
      endpoint: "query",
      form: new URLSearchParams({ query: text, timeout: "20s" }),
    };
  }

  const allowed = new Set(["query", "time", "start", "end", "step"]);
  for (const key of Object.keys(envelope)) {
    if (!allowed.has(key)) invalid(`Unsupported query field '${key}'`);
  }
  const query = String(envelope.query ?? "").trim();
  if (!query) invalid("PromQL query must not be empty");
  if (new TextEncoder().encode(query).length > MAX_QUERY_BYTES)
    invalid("PromQL query exceeds 8192 UTF-8 bytes");
  const form = new URLSearchParams({ query, timeout: "20s" });
  const hasRange =
    envelope.start !== undefined ||
    envelope.end !== undefined ||
    envelope.step !== undefined;
  if (hasRange) {
    if (
      envelope.start === undefined ||
      envelope.end === undefined ||
      envelope.step === undefined
    )
      invalid("Range queries require start, end and step");
    if (envelope.time !== undefined)
      invalid("time cannot be combined with start, end and step");
    const start = validateTime(envelope.start, "start");
    const end = validateTime(envelope.end, "end");
    const step = validateStep(envelope.step);
    form.set("start", start);
    form.set("end", end);
    form.set("step", step);
    return { endpoint: "query_range", form };
  }
  if (envelope.time !== undefined)
    form.set("time", validateTime(envelope.time, "time"));
  return { endpoint: "query", form };
}

function parseLimit(raw: unknown, fallback: number): number {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1)
    invalid("limit must be a positive integer");
  return Math.min(value, MAX_ROWS);
}

function parseOffset(raw: unknown): number {
  const value = raw === undefined ? 0 : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_OFFSET)
    invalid(`offset must be an integer between 0 and ${MAX_OFFSET}`);
  return value;
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Prometheus returned no response body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES)
        throw new Error("Prometheus response exceeds 2 MiB");
      chunks.push(next.value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Keep the original read failure.
    }
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const text = new TextDecoder().decode(bytes);
  if (!text.trim()) throw new Error("Prometheus returned an empty response");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Prometheus returned invalid JSON");
  }
}

function errorFromResponse(response: Response, payload: unknown): Error {
  if (response.status === 401 || response.status === 403) {
    return Object.assign(new Error("Prometheus authorization failed"), {
      status: response.status,
    });
  }
  const body = payload as { status?: unknown; error?: unknown } | null;
  const detail =
    body && body.status === "error" && typeof body.error === "string"
      ? exceptionMessage(body.error)
      : "";
  return Object.assign(
    new Error(
      detail
        ? `Prometheus query failed: ${detail}`
        : `Prometheus query failed (HTTP ${response.status})`
    ),
    { status: response.status }
  );
}

function columnType(value: unknown): string {
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (value && typeof value === "object") return "json";
  return "string";
}

function buildColumns(rows: JsonObject[]): { name: string; type: string }[] {
  const columns = new Map<string, string>();
  if (rows.length === 0) {
    columns.set("timestamp", "string");
    columns.set("value", "number");
    return [...columns].map(([name, type]) => ({ name, type }));
  }
  for (const row of rows) {
    for (const [name, value] of Object.entries(row)) {
      if (!columns.has(name) && value !== null && value !== undefined)
        columns.set(name, columnType(value));
    }
  }
  return [...columns].map(([name, type]) => ({ name, type }));
}

function compareValues(a: unknown, b: unknown): number {
  if (a === null || a === undefined)
    return b === null || b === undefined ? 0 : -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

/** Runs read-only PromQL through the gateway-bound HTTP transport. */
export async function queryPrometheus(
  ctx: QueryContext<PrometheusConfig>,
  fetchImpl: FetchLike = fetch
): Promise<QueryResult> {
  if (ctx.exactMatch || ctx.selection)
    invalid("Prometheus connector does not support SQL filters");
  const base = validateBaseUrl(ctx.config?.PROMETHEUS_URL);
  const { endpoint, form } = parseQuery(ctx.query);
  const limit = parseLimit(ctx.limit, 50);
  const offset = parseOffset(ctx.offset);
  const url = new URL(`/api/v1/${endpoint}`, base);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      redirect: "error",
    });
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status !== undefined)
      throw error;
    throw Object.assign(new Error("Prometheus transport failed"), {
      status: 502,
    });
  }

  let payload: unknown;
  try {
    payload = await readJson(response);
  } catch (error) {
    if (!response.ok) throw errorFromResponse(response, null);
    throw error;
  }
  if (!response.ok) throw errorFromResponse(response, payload);

  const body = payload as {
    status?: unknown;
    error?: unknown;
    errorType?: unknown;
    data?: { resultType?: unknown; result?: unknown };
  } | null;
  if (!body || body.status !== "success" || !body.data)
    throw Object.assign(
      new Error(
        typeof body?.error === "string"
          ? `Prometheus query failed: ${exceptionMessage(body.error)}`
          : "Prometheus returned an unsuccessful response"
      ),
      { status: 502 }
    );

  const resultType = body.data.resultType;
  const result = body.data.result;
  const rows: JsonObject[] = [];
  if (resultType === "vector") {
    if (!Array.isArray(result))
      throw new Error("Prometheus returned an invalid vector result");
    for (const item of result) {
      const sample = item as { metric?: unknown; value?: unknown };
      if (!Array.isArray(sample.value) || sample.value.length < 2)
        throw new Error("Prometheus returned an invalid vector sample");
      rows.push(sampleRow(sample.metric, sample.value[0], sample.value[1]));
    }
  } else if (resultType === "matrix") {
    if (!Array.isArray(result))
      throw new Error("Prometheus returned an invalid matrix result");
    for (const item of result) {
      const series = item as { metric?: unknown; values?: unknown };
      if (!Array.isArray(series.values))
        throw new Error("Prometheus returned an invalid matrix series");
      for (const sample of series.values) {
        if (!Array.isArray(sample) || sample.length < 2)
          throw new Error("Prometheus returned an invalid matrix sample");
        rows.push(sampleRow(series.metric, sample[0], sample[1]));
      }
    }
  } else if (resultType === "scalar" || resultType === "string") {
    if (!Array.isArray(result) || result.length < 2)
      throw new Error("Prometheus returned an invalid scalar result");
    rows.push(sampleRow({}, result[0], result[1], resultType === "scalar"));
  } else {
    throw new Error(
      `Unsupported Prometheus result type '${String(resultType)}'`
    );
  }

  if (ctx.sort) {
    const column = ctx.sort.column;
    if (column && !buildColumns(rows).some(({ name }) => name === column))
      invalid(`Unknown sort column '${column}'`);
    if (column) {
      const direction = ctx.sort.order === "desc" ? -1 : 1;
      rows.sort((a, b) => direction * compareValues(a[column], b[column]));
    }
  }

  const total = rows.length;
  const page = rows.slice(offset, offset + limit);
  return {
    rows: page,
    columns: buildColumns(page),
    total,
  };
}

export default class PrometheusConnector extends ConnectorRuntime<
  Record<string, unknown>,
  PrometheusConfig
> {
  readonly definition: RuntimeConnectorDefinition<
    Record<string, unknown>,
    PrometheusConfig
  > = {
    key: "prometheus",
    name: "Prometheus",
    version: "1.0.1",
    description:
      "Run read-only PromQL against an organization-owned Prometheus HTTP API. Plain PromQL runs an instant query; a JSON object {query,start,end,step} runs a bounded range query. Only /api/v1/query and /api/v1/query_range are reachable; admin, target, config and lifecycle APIs are never called. Results are flattened series rows with label columns plus sample timestamp and value. Labels named timestamp or value gain label_ prefixes until unused; other label names stay unchanged. Sort by returned column names.",
    authSchema: {
      methods: [
        {
          type: "env_keys",
          required: true,
          scope: "connection",
          fields: [
            {
              key: "AUTHORIZATION",
              label: "Prometheus HTTP authorization",
              secret: true,
              required: true,
            },
          ],
        },
      ],
    },
    optionsSchema: {
      type: "object",
      properties: {
        PROMETHEUS_URL: { type: "string", format: "uri" },
      },
      required: ["PROMETHEUS_URL"],
      additionalProperties: false,
    },
  };

  async query(ctx: QueryContext<PrometheusConfig>): Promise<QueryResult> {
    return queryPrometheus(ctx);
  }
}
