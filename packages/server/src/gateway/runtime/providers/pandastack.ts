import { createHash } from "node:crypto";
import { createLogger, normalizeDomainPattern } from "@lobu/core";
import { remoteCwd } from "../workspace.js";
import {
  RuntimeInfrastructureError,
  type RuntimeExecutionOutcome,
} from "../types.js";
import type {
  GatewayRuntimeProvider,
  RuntimeExecContext,
  RuntimeExecResult,
} from "../types.js";

const logger = createLogger("pandastack-runtime");

/**
 * PandaStack runtime (gateway side): each (org, agent, conversation) gets one
 * persistent Firecracker microVM sandbox. It sleeps when idle and wakes on the
 * next command, so the filesystem is the persistent source of truth (no file
 * sync), as with the Vercel provider.
 *
 * The agent's egress allow/deny lists become the sandbox's PandaStack network
 * rule, which is enforced on the host outside the VM: no internet by default,
 * only the listed names otherwise.
 */

const DEFAULT_API_URL = "https://api.pandastack.ai";
const REMOTE_WORKSPACE_DIR = "/workspace";
/** Metadata key that names the sandbox for (org, agent, conversation). */
const NAME_KEY = "lobu.sandbox";
/** Most characters of stdout (and of stderr) one command returns. */
const MAX_STREAM_CHARS = 8 * 1024 * 1024;

function apiUrl(): string {
  const raw = process.env.LOBU_PANDASTACK_API_URL?.trim();
  if (!raw) return DEFAULT_API_URL;
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+\/?$/.test(raw)) {
    logger.warn("LOBU_PANDASTACK_API_URL is not a plain origin — using the default");
    return DEFAULT_API_URL;
  }
  return raw.replace(/\/$/, "");
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function template(): string {
  const t = process.env.LOBU_PANDASTACK_TEMPLATE?.trim();
  return t && /^[A-Za-z0-9._-]{1,64}$/.test(t) ? t : "base";
}

/** Seconds of inactivity before the sandbox sleeps (it wakes on the next command). */
function idleSeconds(): number {
  return Math.floor(
    parsePositiveInt(
      process.env.LOBU_PANDASTACK_IDLE_TIMEOUT_MS,
      parsePositiveInt(process.env.TIMEOUT_MINUTES, 10) * 60 * 1000
    ) / 1000
  );
}

export function stableSandboxName(params: {
  organizationId?: string;
  agentId: string;
  conversationId: string;
}): string {
  // Same identity as the Vercel provider: sha256(org:agent:conversation).
  const hash = createHash("sha256")
    .update(
      `${params.organizationId || ""}:${params.agentId}:${params.conversationId}`
    )
    .digest("hex")
    .slice(0, 32);
  return `lobu-${hash}`;
}

/** PandaStack's network rule (POST /v1/sandboxes "network", PUT .../network). */
export interface PandaStackNetworkPolicy {
  allow_out: string[];
  deny_out?: string[];
}

/**
 * Lobu's canonical pattern (`normalizeDomainPattern`: lowercase, punycode,
 * "*.x" → ".x") to PandaStack's entry. PandaStack rules have no port, so a
 * "host:port" entry allows the host on every port; regex entries ("/…/")
 * cannot be expressed and are dropped (fail closed).
 */
function toPandaStackName(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.startsWith("/")) return null;
  if (trimmed === "*") return "*";
  const canonical = normalizeDomainPattern(trimmed).replace(/:\d+$/, "");
  if (!/^\.?[a-z0-9._-]+$/.test(canonical)) return null;
  return canonical.startsWith(".") ? `*${canonical}` : canonical;
}

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).filter(
    (entry): entry is string => typeof entry === "string"
  );
}

/**
 * Map the agent's signed allow/deny lists (plus gateway-derived extra hosts)
 * to a PandaStack network rule.
 *
 *  - No allow list → no internet (`allow_out: []`), as everywhere in Lobu.
 *  - "*" with no deny → everything.
 *  - "*" with a deny → "*" is dropped, as in the Vercel provider: PandaStack
 *    refuses "everything except" (a denied name stays reachable by IP).
 *  - Allow ".x" (subdomains, the grant semantics of `patternReaches`) → "*.x".
 *  - Deny ".x" covers its apex too (denylist semantics) → "x" and "*.x".
 *    PandaStack enforces deny_out itself, so an allow entry that overlaps a
 *    deny keeps everything the deny does not cover.
 *  - A deny entry that cannot be expressed (regex, "*", garbage) → no
 *    internet: dropping it would lift a restriction.
 */
export function networkPolicyFromDomains(
  allowed: unknown,
  denied?: unknown,
  extraAllowed: string[] = []
): PandaStackNetworkPolicy {
  const deny = new Set<string>();
  let unexpressedDeny = false;
  for (const raw of strings(denied)) {
    const name = toPandaStackName(raw);
    if (!name || name === "*") {
      // A deny PandaStack cannot express (a regex, "*", garbage) must not
      // widen access: dropping it would lift a restriction. Fail closed.
      unexpressedDeny = true;
      continue;
    }
    if (name.startsWith("*.")) {
      deny.add(name.slice(2));
      deny.add(name);
    } else {
      deny.add(name);
    }
  }
  const allow = new Set<string>();
  for (const raw of [...strings(allowed), ...extraAllowed]) {
    const name = toPandaStackName(raw);
    if (name) allow.add(name);
  }
  if (unexpressedDeny) {
    logger.warn("A denied domain cannot be expressed as a PandaStack rule; blocking all egress");
    return { allow_out: [] };
  }
  if (allow.has("*")) {
    if (deny.size === 0) return { allow_out: ["*"] };
    allow.delete("*");
  }
  const allowOut = [...allow].sort();
  if (allowOut.length === 0) return { allow_out: [] };
  return deny.size > 0
    ? { allow_out: allowOut, deny_out: [...deny].sort() }
    : { allow_out: allowOut };
}

/** Single-quote `s` for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The one shell line PandaStack runs (its exec API takes a command string,
 * run by the guest's shell as root). The agent's command is passed to
 * `bash -lc` as ONE quoted argument, never spliced into the line, so its
 * meaning does not change (see `execArgv` in the Vercel provider for the
 * `&&`/`&` precedence bug splicing caused). Connector env is exported first;
 * names are validated, values quoted.
 */
export function execLine(
  cwd: string,
  command: string,
  env?: Record<string, string>
): string {
  const exports = Object.entries(env ?? {})
    .filter(([name]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    .map(([name, value]) => `export ${name}=${shellQuote(String(value))}; `)
    .join("");
  return `${exports}mkdir -p -- ${shellQuote(cwd)} && cd -- ${shellQuote(
    cwd
  )} && exec /bin/bash -lc ${shellQuote(command)}`;
}

interface SandboxRow {
  id: string;
  status?: string;
  created_at?: string;
  metadata?: Record<string, string>;
}

/** Statuses a command can run in (a sleeping sandbox wakes on exec). */
const USABLE = new Set(["running", "paused", "hibernated", "hibernating"]);

type Fetch = typeof fetch;

/** Error from the PandaStack API, carrying its HTTP status. */
class PandaStackApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "PandaStackApiError";
  }
}

async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: unknown };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    // not JSON
  }
  return text.slice(0, 500) || res.statusText;
}

export class PandaStackClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = apiUrl(),
    private readonly fetchImpl: Fetch = fetch
  ) {}

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 60_000
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        "user-agent": "lobu-pandastack-runtime",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new PandaStackApiError(
        `PandaStack ${method} ${path.split("?")[0]} answered ${res.status}: ${await readError(res)}`,
        res.status
      );
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  list(): Promise<SandboxRow[]> {
    return this.request<SandboxRow[]>("GET", "/v1/sandboxes");
  }

  get(id: string): Promise<SandboxRow> {
    return this.request<SandboxRow>("GET", `/v1/sandboxes/${encodeURIComponent(id)}`);
  }

  create(name: string, network: PandaStackNetworkPolicy): Promise<SandboxRow> {
    return this.request<SandboxRow>(
      "POST",
      "/v1/sandboxes",
      {
        template: template(),
        persistent: true,
        ttl_seconds: idleSeconds(),
        metadata: { [NAME_KEY]: name, "lobu.backend": "worker" },
        network,
      },
      120_000
    );
  }

  delete(id: string): Promise<void> {
    return this.request<void>("DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`);
  }

  setNetwork(id: string, network: PandaStackNetworkPolicy): Promise<unknown> {
    return this.request("PUT", `/v1/sandboxes/${encodeURIComponent(id)}/network`, network);
  }

  /**
   * Run one command through the SSE endpoint (`/exec/stream`), which is not
   * cut by the gateway's response timeout the way a blocking `/exec` is.
   */
  async exec(
    id: string,
    cmd: string,
    timeoutMs?: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
    const body: Record<string, unknown> = { cmd };
    if (timeoutMs && timeoutMs > 0) body.timeout_seconds = timeoutMs / 1000;
    const res = await this.fetchImpl(
      `${this.baseUrl}/v1/sandboxes/${encodeURIComponent(id)}/exec/stream`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
          accept: "text/event-stream",
          "user-agent": "lobu-pandastack-runtime",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout((timeoutMs && timeoutMs > 0 ? timeoutMs : 600_000) + 60_000),
      }
    );
    if (!res.ok || !res.body) {
      throw new PandaStackApiError(
        `PandaStack exec answered ${res.status}: ${await readError(res)}`,
        res.status
      );
    }
    return parseExecStream(res.body);
  }
}

/** Collect an `/exec/stream` SSE body: stdout/stderr chunks, then exit or error. */
export async function parseExecStream(
  stream: ReadableStream<Uint8Array>
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  const decoder = new TextDecoder();
  let buffer = "";
  let stdout = "";
  let stderr = "";
  let stdoutCut = false;
  let stderrCut = false;
  // Keep at most MAX_STREAM_CHARS of each stream: a command like `yes` must
  // not fill the gateway's memory. The rest is read and dropped, so the exit
  // code still arrives.
  const keep = (current: string, chunk: unknown): [string, boolean] => {
    if (typeof chunk !== "string" || !chunk) return [current, false];
    const room = MAX_STREAM_CHARS - current.length;
    if (chunk.length <= room) return [current + chunk, false];
    return [current + chunk.slice(0, Math.max(0, room)), true];
  };
  const notice = (text: string, cut: boolean) =>
    cut
      ? `${text}${text.endsWith("\n") || !text ? "" : "\n"}[output truncated at ${MAX_STREAM_CHARS} characters]\n`
      : text;
  const done = (exitCode: number, timedOut: boolean) => ({
    stdout: notice(stdout, stdoutCut),
    stderr: notice(stderr, stderrCut),
    exitCode,
    timedOut,
  });
  const handle = (event: string, data: string) => {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    switch (event) {
      case "stdout": {
        const [next, cut] = keep(stdout, payload.chunk);
        stdout = next;
        stdoutCut ||= cut;
        return undefined;
      }
      case "stderr": {
        const [next, cut] = keep(stderr, payload.chunk);
        stderr = next;
        stderrCut ||= cut;
        return undefined;
      }
      case "exit":
        return done(typeof payload.exit_code === "number" ? payload.exit_code : 1, false);
      case "error": {
        if (payload.timed_out === true) return done(124, true);
        const message = typeof payload.error === "string" ? payload.error : data;
        throw new RuntimeInfrastructureError(
          `PandaStack could not finish the command: ${message}`,
          { retryable: false, outcome: "unknown" }
        );
      }
      default:
        return undefined;
    }
  };
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    // Events are separated by a blank line; ": keep-alive" comments are ignored.
    let sep = buffer.indexOf("\n\n");
    while (sep !== -1) {
      const raw = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      if (data.length > 0) {
        const result = handle(event, data.join("\n"));
        if (result) {
          void reader.cancel().catch(() => {});
          return result;
        }
      }
      sep = buffer.indexOf("\n\n");
    }
    if (done) break;
  }
  // The stream ended without exit or error: the load balancer cut it, and the
  // command may still be running.
  throw new RuntimeInfrastructureError(
    "PandaStack stream ended before the command finished. The command MAY still be running or have completed — do not assume it needs re-running.",
    { retryable: false, outcome: "unknown" }
  );
}

/**
 * Normalize a PandaStack failure into a {@link RuntimeInfrastructureError}. A
 * 402 is an account that must add a card or a plan; 429 and 5xx are retryable
 * (the defaults of RuntimeInfrastructureError).
 */
function asRuntimeInfrastructureError(
  error: unknown,
  stage: string,
  outcome: RuntimeExecutionOutcome
): RuntimeInfrastructureError {
  if (error instanceof RuntimeInfrastructureError) return error;
  const status = error instanceof PandaStackApiError ? error.status : undefined;
  const detail = error instanceof Error ? error.message : String(error);
  return new RuntimeInfrastructureError(
    `Sandbox runtime failed to ${stage}: ${detail}`,
    { status, outcome, cause: error }
  );
}

/**
 * Gateway-replica cache: sandbox name → id. A cache only, never the source of
 * truth: a miss lists the account's sandboxes (another replica may have
 * created it), and a stale id is dropped when PandaStack answers 404. The
 * network rule is NOT cached: another replica may have changed it since.
 */
const idByName = new Map<string, string>();
const CACHE_LIMIT = 5_000;

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= CACHE_LIMIT && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function oldestFirst(a: SandboxRow, b: SandboxRow): number {
  return (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id.localeCompare(b.id);
}

async function findByName(client: PandaStackClient, name: string): Promise<SandboxRow | undefined> {
  const rows = await client.list();
  const matches = rows
    .filter((row) => row.metadata?.[NAME_KEY] === name && USABLE.has(row.status ?? ""))
    .sort(oldestFirst);
  return matches[0];
}

/**
 * Get or create the conversation's sandbox, with its network rule in force.
 * Two replicas racing on a first message can both create one; the loser sees
 * the older sandbox on its re-list, deletes its own, and uses the older.
 */
async function sandboxForRequest(
  client: PandaStackClient,
  ctx: RuntimeExecContext,
  network: PandaStackNetworkPolicy,
  retryGone = true
): Promise<string> {
  const name = stableSandboxName(ctx);
  let id = idByName.get(name);
  if (!id) {
    const found = await findByName(client, name);
    id = found?.id;
  }
  // The rule is in force when this call created the sandbox with it; for any
  // sandbox that already existed it is set again (PUT is idempotent), because
  // another replica may have changed it since this one last did.
  let ruleSet = false;
  if (!id) {
    const created = await client.create(name, network);
    const winner = await findByName(client, name);
    if (winner && winner.id !== created.id) {
      await client.delete(created.id).catch(() => {});
      id = winner.id;
    } else {
      id = created.id;
      ruleSet = true;
    }
  }
  remember(idByName, name, id);
  if (!ruleSet) {
    try {
      await client.setNetwork(id, network);
    } catch (error) {
      // The sandbox was deleted or reaped since it was cached or listed: drop
      // it and look up or create the conversation's sandbox once more.
      if (retryGone && error instanceof PandaStackApiError && error.status === 404) {
        logger.warn({ id }, "PandaStack sandbox gone; looking it up again");
        forget(name, id);
        return sandboxForRequest(client, ctx, network, false);
      }
      throw error;
    }
  }
  return id;
}

function forget(name: string, id: string): void {
  if (idByName.get(name) === id) idByName.delete(name);
}

type ClientFactory = (apiKey: string) => PandaStackClient;
const defaultClientFactory: ClientFactory = (apiKey) => new PandaStackClient(apiKey);
let clientFactory: ClientFactory = defaultClientFactory;

export const __testOnly = {
  execLine,
  networkPolicyFromDomains,
  parseExecStream,
  stableSandboxName,
  reset(): void {
    idByName.clear();
    clientFactory = defaultClientFactory;
  },
  sandboxForRequest,
  /** Make `exec` use this client (tests only; `reset` restores the default). */
  setClientFactory(factory: ClientFactory): void {
    clientFactory = factory;
  },
  MAX_STREAM_CHARS,
};

export const pandastackGatewayRuntimeProvider: GatewayRuntimeProvider = {
  id: "pandastack",
  credentialFields: [
    {
      key: "apiKey",
      systemEnvVar: "PANDASTACK_API_KEY",
      required: true,
      secret: true,
      label: "API key",
    },
  ],
  async exec(ctx: RuntimeExecContext): Promise<RuntimeExecResult> {
    const apiKey = ctx.credentials.values.apiKey;
    if (!apiKey) {
      throw new RuntimeInfrastructureError("PANDASTACK_API_KEY is not set", {
        retryable: false,
        outcome: "not_started",
      });
    }
    const client = clientFactory(apiKey);
    // No ensurePackages yet, so the nix substituters are not added to the
    // rule: the route reports contributed packages as not provisioned.
    const network = networkPolicyFromDomains(ctx.allowedDomains, ctx.deniedDomains);
    const name = stableSandboxName(ctx);
    const cwd = remoteCwd(ctx.cwd, ctx.workspaceDir, REMOTE_WORKSPACE_DIR);
    const line = execLine(cwd, ctx.command, ctx.env);

    // One retry when the cached sandbox is gone (deleted or reaped): a 404 or
    // 409 from exec comes before the command starts.
    for (let attempt = 0; attempt < 2; attempt++) {
      let id: string;
      try {
        id = await sandboxForRequest(client, ctx, network);
      } catch (error) {
        throw asRuntimeInfrastructureError(error, "provision sandbox", "not_started");
      }
      try {
        const result = await client.exec(id, line, ctx.timeoutMs);
        return {
          stdout: result.stdout,
          stderr: result.timedOut
            ? `${result.stderr}${result.stderr.endsWith("\n") || !result.stderr ? "" : "\n"}Command timed out after ${Math.round((ctx.timeoutMs ?? 0) / 1000)}s and was stopped.\n`
            : result.stderr,
          exitCode: result.exitCode,
          meta: { provider: "pandastack", id, name, cwd },
        };
      } catch (error) {
        if (
          attempt === 0 &&
          error instanceof PandaStackApiError &&
          (error.status === 404 || error.status === 409)
        ) {
          logger.warn({ id, status: error.status }, "PandaStack sandbox gone; creating a new one");
          forget(name, id);
          continue;
        }
        // Dispatch failed or the stream broke: whether the command ran is unknown.
        throw asRuntimeInfrastructureError(error, "run command", "unknown");
      }
    }
    throw new RuntimeInfrastructureError("PandaStack sandbox could not be reached", {
      outcome: "not_started",
    });
  },
};
