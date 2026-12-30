/**
 * Contract tests for the shared server lifecycle spine.
 *
 * The point of these tests is to lock the invariants that drift between
 * `server.ts` (Postgres) and `start-local.ts` (embedded Postgres) used to break (issue
 * #948 + the #943 7-hygiene catch-up):
 *
 *   1. Middleware ordering on the Hono wrapper:
 *      peer-address stash → env-inject → HTTP span → request logger → structured-5xx-capture
 *      → caller-abort 499 → database-shutdown refusal → onError
 *   2. Route mounts: `/lobu` mounted only when lobuApp is non-null; `/` always.
 *   3. Shutdown drains in-flight requests before gateway/db teardown, a
 *      kept-alive connection cannot carry a worker's completion into it, and a
 *      request that reaches the closed database gets a retriable 503 the
 *      worker's completion delivery rides out.
 *   4. `serializeBootError` walks nested cause chains and never returns `{}`.
 *
 * The wrapper-app and serializer assertions exercise real code paths, and the
 * live-drain cases boot the real lifecycle against an ephemeral HTTP server;
 * the worker-completion case also uses the real pool and Postgres.
 */

import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import type { Context } from "hono";
import { completeSyncOnce, WorkerClient } from "@lobu/connector-worker/daemon";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpan, currentTraceLogFields, initTracing, runInSpanContext, shutdownTracing, SpanKind, SpanStatusCode } from "@lobu/core";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { getTestDb } from "./setup/test-db";
import { createTestOrganization } from "./setup/test-fixtures";

// This suite replaces the wrapper's collaborators. Other integration suites
// import the real wrapper, so its cached module must not cross this boundary.
vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());

// --- heavy collaborators of createServerLifecycle, replaced so the spine
// --- boots in-process against a real ephemeral HTTP server.
// Spread the real module: this mock leaks into other files sharing the worker,
// and a hand-listed shape silently drops any export db/client later gains —
// which surfaces far away as `No "<export>" export is defined on the mock`
// inside whichever module happens to load under it. db/client has no
// import-time side effects (the pool is created lazily by getDb), so keeping
// the real exports costs nothing.
vi.mock("../db/client", async (importOriginal) => ({
	...((await importOriginal()) as Record<string, unknown>),
	shutdownDb: vi.fn(async () => {}),
}));
vi.mock("../dev-vite", () => ({ mountViteDev: vi.fn(async () => null) }));
vi.mock("../workspace", async (importOriginal) => ({
	...((await importOriginal()) as Record<string, unknown>),
	initWorkspaceProvider: vi.fn(async () => undefined),
}));
// initLobuGateway must return the SAME app instance the test wires routes
// onto — Hono's `.route()` copies the sub-app's routes at mount time, so a
// late-built app would silently 404.
const gwAppSlot = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("../lobu/gateway", () => ({
	initLobuGateway: vi.fn(async () => gwAppSlot.app),
	stopLobuGateway: vi.fn(async () => {}),
	getLobuCoreServices: vi.fn(() => ({ getQueue: vi.fn(() => ({})) })),
}));
vi.mock("../scheduled/check-stalled-executions", () => ({
	startStaleRunReaper: vi.fn(() => vi.fn()),
}));
vi.mock("../scheduled/jobs", () => ({
	bootTaskScheduler: vi.fn(async () => ({ stop: vi.fn(async () => {}) })),
}));
vi.mock("../connectors/webhook-delivery", () => ({
	startConnectorRecordWorker: vi.fn(async () => {}),
}));
vi.mock("../scheduled/embedded-connector-worker", () => ({
	startEmbeddedConnectorWorker: vi.fn(() => null),
}));

vi.mock("../utils/logger", () => {
	// Recursive `child` is required because several modules (e.g.
	// auth/subject-identities.ts) call `logger.child(...)` at module-load
	// time. Match pino's interface so any caller's `.info / .warn / .error /
	// .child` works without instrumentation.
	const make = (): Record<string, unknown> => {
		const self: Record<string, unknown> = {
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
			debug: vi.fn(),
			trace: vi.fn(),
			fatal: vi.fn(),
		};
		self.child = vi.fn(() => self);
		return self;
	};
	const logger = make();
	return { default: logger };
});

// The wrapper imports `mainApp` from `./index` to mount at `/`. The real
// module pulls in ~1370 lines of routes + auth + connector graphs we don't
// need here, and forces a Postgres connection at load time. Replace it with
// a real Hono app constructed via async `Hono` import inside the factory so
// the mock matches the same shape the wrapper expects (Hono with `.fetch`).
vi.mock("../index", async () => {
	const { Hono } = await import("hono");
	const app = new Hono();
	app.get("/health", (c) => c.text("main-ok"));
	return {
		app,
		setViteDev: vi.fn(),
		isAuthorizationReadOnlyToolName: () => false,
	};
});

describe("serializeBootError", () => {
	it("returns message + stack for a plain Error", async () => {
		const { serializeBootError } = await import("../server-lifecycle");
		const err = new Error("boom");
		const out = serializeBootError(err);
		expect(out.type).toBe("Error");
		expect(out.message).toBe("boom");
		expect(typeof out.stack).toBe("string");
	});

	it("walks nested cause chains", async () => {
		const { serializeBootError } = await import("../server-lifecycle");
		const inner = new Error("inner");
		const outer = new Error("outer", { cause: inner });
		const out = serializeBootError(outer);
		expect(out.message).toBe("outer");
		const cause = out.cause as Record<string, unknown> | undefined;
		expect(cause?.message).toBe("inner");
	});

	it("preserves ZodError-shaped issues array", async () => {
		const { serializeBootError } = await import("../server-lifecycle");
		const err = Object.assign(new Error("validation failed"), {
			issues: [{ path: ["DATABASE_URL"], message: "required" }],
		});
		const out = serializeBootError(err);
		expect(out.issues).toEqual([
			{ path: ["DATABASE_URL"], message: "required" },
		]);
	});

	it("handles non-object values without throwing", async () => {
		const { serializeBootError } = await import("../server-lifecycle");
		expect(serializeBootError("a string")).toEqual({
			value: "a string",
			type: "string",
		});
		expect(serializeBootError(null)).toEqual({ value: "null" });
		expect(serializeBootError(undefined)).toEqual({ value: "undefined" });
	});
});

describe("reportBootFailure", () => {
	function captureStderr(fn: () => void): string {
		let out = "";
		const write = vi
			.spyOn(process.stderr, "write")
			.mockImplementation((chunk: string | Uint8Array) => {
				out += typeof chunk === "string" ? chunk : chunk.toString();
				return true;
			});
		const exit = vi
			.spyOn(process, "exit")
			.mockImplementation((() => {
				throw new Error("__exit__");
			}) as never);
		try {
			fn();
		} catch (e) {
			if ((e as Error).message !== "__exit__") throw e;
		} finally {
			write.mockRestore();
			exit.mockRestore();
		}
		return out;
	}

	it("prints a BootConfigError cleanly — no prefix, no stack", async () => {
		const { reportBootFailure } = await import("../server-lifecycle");
		const { BootConfigError } = await import("../utils/errors");
		const { default: logger } = await import("../utils/logger");
		const error = logger.error as ReturnType<typeof vi.fn>;
		error.mockClear();
		const out = captureStderr(() =>
			reportBootFailure(new BootConfigError("run `lobu init` first")),
		);
		expect(out).toContain("run `lobu init` first");
		expect(out).not.toContain("Failed to start server:");
		expect(out).not.toMatch(/\n\s+at /);
		expect(error).not.toHaveBeenCalled();
	});

	it("prints a plain Error with the crash prefix and stack", async () => {
		const { reportBootFailure } = await import("../server-lifecycle");
		const { default: logger } = await import("../utils/logger");
		const error = logger.error as ReturnType<typeof vi.fn>;
		error.mockClear();
		const out = captureStderr(() => reportBootFailure(new Error("kaboom")));
		expect(out).toContain("Failed to start server:");
		expect(out).toContain("kaboom");
		expect(out).toMatch(/\n\s+at /);
		expect(error).toHaveBeenCalledOnce();
	});

	// A dependency that rejects with no value (embedded-postgres on any early
	// exit) or throws a message-less error must still leave a reason to act on.
	it.each([
		["undefined", undefined, "undefined"],
		["a string", "pg exited", "pg exited"],
		["a whitespace-only string", "\n", "string"],
		["an empty-message error with a code", Object.assign(new Error(""), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
	])("names the failure when boot rejects with %s", async (_label, rejection, expected) => {
		const { reportBootFailure } = await import("../server-lifecycle");
		const reason = captureStderr(() => reportBootFailure(rejection))
			.split("\n", 1)[0]
			.replace("Failed to start server:", "");
		expect(reason).toContain(expected);
	});
});

describe("buildWrapperApp", () => {
	it("isolates concurrent HTTP traces, parents async work, and exports only normalized request attributes", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { Hono } = await import("hono");
		const exporter = new InMemorySpanExporter();
		await shutdownTracing();
		initTracing({ serviceName: "wrapper-tracing-test", spanProcessors: [new SimpleSpanProcessor(exporter)] });
		try {
			const app = new Hono();
			app.get("/records/:id", async (c) => {
				const id = c.req.param("id");
				c.set("user", { id, email: "private@example.test", name: "Private", emailVerified: true });
				c.set("organizationId", `org-${id}`);
				await new Promise((resolve) => setTimeout(resolve, 2));
				const child = createSpan("async child");
				child?.end();
				return c.json(currentTraceLogFields());
			});
			const wrapper = buildWrapperApp({} as never, app, app as never);
			const ambient = createSpan("unrelated ambient work");
			const [first, second] = await runInSpanContext(ambient, () => Promise.all([
				wrapper.request("/lobu/records/synthetic-one?token=private-query", { headers: {
					traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
					"cf-ray": "a53b9d57c926253b-LHR", authorization: "Bearer private-token",
				} }),
				wrapper.request("/records/synthetic-two?email=private@example.test", { headers: {
					traceparent: "invalid-private-header", "cf-ray": "private@example.test",
				} }),
			]));
			ambient?.end();
			expect(first.status).toBe(200);
			expect(second.status).toBe(200);
			const spans = exporter.getFinishedSpans();
			const requests = spans.filter((span) => span.kind === SpanKind.SERVER);
			expect(requests).toHaveLength(2);
			for (const [id, response, route] of [["synthetic-one", first, "/lobu/records/:id"], ["synthetic-two", second, "/records/:id"]] as const) {
				const request = requests.find((span) => span.attributes["user.id"] === id)!;
				expect(request.attributes).toMatchObject({ "http.request.method": "GET", "http.route": route, "http.response.status_code": 200, "lobu.org_id": `org-${id}` });
				expect((await response.json()).trace_id).toBe(request.spanContext().traceId);
				expect(request.spanContext().traceId).not.toBe(ambient?.spanContext().traceId);
				expect(spans.filter((span) => span.name === "async child" && span.parentSpanContext?.spanId === request.spanContext().spanId)).toHaveLength(1);
				if (id === "synthetic-one") {
					expect(request.spanContext().traceId).toBe("11111111111111111111111111111111");
					expect(request.parentSpanContext?.spanId).toBe("2222222222222222");
					expect(request.attributes.cf_ray).toBe("a53b9d57c926253b");
				} else {
					expect(request.parentSpanContext).toBeUndefined();
					expect(request.attributes.cf_ray).toBeUndefined();
				}
			}
			expect(JSON.stringify(requests.map((span) => ({ attributes: span.attributes, events: span.events, status: span.status })))).not.toMatch(/private-query|private-token|private@example|invalid-private-header/);
		} finally {
			await shutdownTracing();
		}
	});

	it("records grouped, parameterized errors for returned and thrown failures", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { routeFailure } = await import("../diagnostics");
		const { ToolUserError } = await import("../utils/errors");
		const { Hono } = await import("hono");
		const { HTTPException } = await import("hono/http-exception");
		const exporter = new InMemorySpanExporter();
		await shutdownTracing();
		initTracing({ serviceName: "wrapper-failure-test", spanProcessors: [new SimpleSpanProcessor(exporter)] });
		try {
			const app = new Hono();
			app.get("/returned", (c) => c.json({ error: "private-returned-error" }, 500));
			// A route's own 5xx thrown with its failure keeps its response; the failure is the span's cause.
			app.get("/captured", (c) => {
				c.header("Retry-After", "60");
				throw routeFailure(c, c.json({ error: "unavailable" }, 503), new ToolUserError("source timed out", 504, "UPSTREAM_TIMEOUT"));
			});
			// A thrown 4xx is the route's answer, not a server failure.
			app.get("/conflict", () => {
				throw new HTTPException(409, { res: Response.json({ error: "conflict" }, { status: 409 }) });
			});
			app.get("/thrown/:id", (c) => {
				throw new Error(`lookup failed for private@example.test run ${c.req.param("id")}`);
			});
			app.all("/any", () => { throw new Error("any-method failure"); });
			const wrapper = buildWrapperApp({} as never, app);
			expect((await wrapper.request("/lobu/returned")).status).toBe(500);
			const captured = await wrapper.request("/lobu/captured");
			expect([captured.status, captured.headers.get("retry-after"), await captured.json()]).toEqual([503, "60", { error: "unavailable" }]);
			const conflict = await wrapper.request("/lobu/conflict");
			expect([conflict.status, await conflict.json()]).toEqual([409, { error: "conflict" }]);
			expect((await wrapper.request("/lobu/any", { method: "PRIVATE_METHOD" })).status).toBe(500);
			for (const id of ["run9f3a1c2e7b4d", "run0b8e6d5c4a3f"]) expect((await wrapper.request(`/lobu/thrown/${id}`)).status).toBe(500);
			expect((await wrapper.request("/private-unmatched-path?token=private-query")).status).toBe(404);
			expect((await wrapper.request("/unknown", { method: "PRIVATE_METHOD" })).status).toBe(404);
			const requests = exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.SERVER);
			expect(requests).toHaveLength(8);
			expect(requests.filter((span) => span.attributes["http.response.status_code"] === 500).map((span) => span.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.ERROR, SpanStatusCode.ERROR, SpanStatusCode.ERROR]);
			expect(requests.find((span) => span.attributes["http.route"] === "/lobu/any")?.attributes["error.grouping"]).toContain("_OTHER /lobu/any");
			expect(requests.find((span) => span.attributes["http.response.status_code"] === 404)?.attributes["http.route"]).toBe("unmatched");
			expect(requests.at(-1)?.attributes["http.request.method"]).toBe("_OTHER");

			const returned = requests.find((span) => span.attributes["http.route"] === "/lobu/returned")!;
			expect(returned.attributes).toMatchObject({ "exception.type": "HttpServerError", "error.kind": "system" });
			expect(requests.find((span) => span.attributes["http.route"] === "/lobu/conflict")?.status.code).toBe(SpanStatusCode.UNSET);
			expect(requests.find((span) => span.attributes["http.route"] === "/lobu/captured")?.attributes).toMatchObject({ "http.response.status_code": 503, "exception.type": "ToolUserError", "error.code": "UPSTREAM_TIMEOUT", "error.kind": "dependency" });
			const thrown = requests.filter((span) => span.attributes["http.route"] === "/lobu/thrown/:id");
			expect(thrown).toHaveLength(2);
			for (const span of thrown) {
				expect(span.attributes).toMatchObject({ "exception.type": "Error", "exception.message": "lookup failed for <email> run <id>", "error.kind": "system" });
				expect(span.events.map((event) => event.name)).toEqual(["exception"]);
				// Frames are recorded without any machine's absolute path.
				for (const frame of String(span.attributes["exception.stacktrace"]).split("\n")) expect(frame).not.toMatch(/^at (?:.+ \()?\//);
			}
			// One defect affecting two runs stays one issue.
			expect(thrown[0].attributes["error.fingerprint"]).toBe(thrown[1].attributes["error.fingerprint"]);
			expect(JSON.stringify(requests.map((span) => ({ name: span.name, attributes: span.attributes, events: span.events, status: span.status })))).not.toMatch(/private-returned|private@example|run9f3a|run0b8e|private-unmatched|private-query|PRIVATE_METHOD|\/Users\//);
		} finally {
			await shutdownTracing();
		}
	});

	it("records outbound fetch as client spans with dependency errors", async () => {
		const exporter = new InMemorySpanExporter();
		await shutdownTracing();
		initTracing({ serviceName: "fetch-tracing-test", spanProcessors: [new SimpleSpanProcessor(exporter)] });
		const upstream = http.createServer((req, res) => {
			res.statusCode = req.url?.startsWith("/ok") ? 200 : 503;
			res.end("private-upstream-body");
		});
		await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
		const closed = net.createServer();
		await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
		const closedPort = (closed.address() as net.AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		try {
			const port = (upstream.address() as net.AddressInfo).port;
			// A fetch with no surrounding work records nothing.
			await (await fetch(`http://127.0.0.1:${port}/ok?background=1`)).text();
			const caller = createSpan("calling work");
			await runInSpanContext(caller, async () => {
				await (await fetch(`http://127.0.0.1:${port}/ok`)).text();
				await (await fetch(`http://127.0.0.1:${port}/items/item7c2f9e1a5b3d?token=private-query`, { method: "POST" })).text();
				await expect(fetch(`http://127.0.0.1:${closedPort}/down`)).rejects.toThrow();
			});
			caller?.end();
			const spans = exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.CLIENT);
			expect(spans).toHaveLength(3);
			const [ok, failed, refused] = spans;
			expect(ok.name).toBe(`HTTP GET 127.0.0.1:${port}`);
			// Each call is traced under the work that made it.
			for (const span of spans) expect(span.parentSpanContext?.spanId).toBe(caller?.spanContext().spanId);
			expect(ok.attributes).toMatchObject({ "http.request.method": "GET", "server.address": `127.0.0.1:${port}`, "url.template": "/ok", "http.response.status_code": 200 });
			expect(ok.status.code).not.toBe(SpanStatusCode.ERROR);
			expect(failed.attributes).toMatchObject({ "http.request.method": "POST", "url.template": "/items/<id>", "http.response.status_code": 503, "exception.type": "UpstreamHttpError", "error.code": "UPSTREAM_5XX", "error.kind": "dependency" });
			expect(failed.status.code).toBe(SpanStatusCode.ERROR);
			expect(refused.attributes).toMatchObject({ "server.address": `127.0.0.1:${closedPort}`, "error.kind": "dependency" });
			expect(refused.status.code).toBe(SpanStatusCode.ERROR);
			expect(JSON.stringify(spans.map((span) => ({ attributes: span.attributes, events: span.events })))).not.toMatch(/private-query|private-upstream-body|item7c2f/);
		} finally {
			await new Promise<void>((resolve) => upstream.close(() => resolve()));
			await shutdownTracing();
		}
	});

	it("reports a provider 5xx the model proxy relays as a dependency failure, response unchanged", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { SecretProxy } = await import("../gateway/proxy/secret-proxy");
		const { Hono } = await import("hono");
		const exporter = new InMemorySpanExporter();
		await shutdownTracing();
		initTracing({ serviceName: "proxy-relay-test", spanProcessors: [new SimpleSpanProcessor(exporter)] });
		const upstream = http.createServer((req, res) => {
			if (req.url?.startsWith("/stream")) {
				res.writeHead(503, { "content-type": "text/event-stream", "retry-after": "7" });
				res.end("data: overloaded\n\n");
				return;
			}
			res.writeHead(req.url?.startsWith("/limited") ? 429 : 503, { "content-type": "application/json", "retry-after": "7" });
			res.end(JSON.stringify({ error: { message: "The model is overloaded." } }));
		});
		await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
		try {
			const port = (upstream.address() as net.AddressInfo).port;
			const proxy = new SecretProxy({ defaultUpstreamUrl: `http://127.0.0.1:${port}` }, { get: async () => null } as never);
			const app = new Hono();
			app.route("/api/proxy", proxy.getApp());
			const wrapper = buildWrapperApp({} as never, app);
			const post = (path: string) => wrapper.request(`/lobu/api/proxy${path}`, { method: "POST", body: "{}" });

			// The caller's SDK retries on the provider's own status, headers and body.
			const unavailable = await post("/unavailable");
			expect([unavailable.status, unavailable.headers.get("retry-after"), await unavailable.json()])
				.toEqual([503, "7", { error: { message: "The model is overloaded." } }]);
			const stream = await post("/stream");
			expect([stream.status, stream.headers.get("content-type"), await stream.text()])
				.toEqual([503, "text/event-stream", "data: overloaded\n\n"]);
			expect((await post("/limited")).status).toBe(429);

			const requests = exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.SERVER);
			expect(requests).toHaveLength(3);
			// The provider failed, not this server: same typed failure as the outbound call's own span.
			for (const span of requests.slice(0, 2)) {
				expect(span.attributes).toMatchObject({ "http.response.status_code": 503, "exception.type": "UpstreamHttpError", "error.code": "UPSTREAM_5XX", "error.kind": "dependency" });
			}
			// A relayed 4xx is the provider's answer to the caller, not a failure to report.
			expect(requests[2].status.code).toBe(SpanStatusCode.UNSET);
		} finally {
			await new Promise<void>((resolve) => upstream.close(() => resolve()));
			await shutdownTracing();
		}
	});

	it("attributes verified settings callers without treating worker agent ids as users", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { Hono } = await import("hono");
		const exporter = new InMemorySpanExporter();
		await shutdownTracing();
		initTracing({ serviceName: "wrapper-principal-test", spanProcessors: [new SimpleSpanProcessor(exporter)] });
		try {
			const app = new Hono();
			app.get("/worker", (c) => {
				c.set("authContext", { via: "worker_token", userId: "synthetic-agent", organizationId: "synthetic-worker-org" });
				return c.text("ok");
			});
			app.get("/settings", (c) => {
				c.set("authContext", { via: "settings_session", userId: "synthetic-user", organizationId: "synthetic-settings-org" });
				return c.text("ok");
			});
			const wrapper = buildWrapperApp({} as never, app);
			await wrapper.request("/lobu/worker");
			await wrapper.request("/lobu/settings");
			const requests = exporter.getFinishedSpans();
			expect(requests.map((span) => span.attributes["user.id"])).toEqual([undefined, "synthetic-user"]);
			expect(requests.map((span) => span.attributes["lobu.org_id"])).toEqual(["synthetic-worker-org", "synthetic-settings-org"]);
		} finally {
			await shutdownTracing();
		}
		expect((await buildWrapperApp({} as never, null).request("/health")).status).toBe(200);
	});

	it("mounts mainApp at / and lobuApp at /lobu when present", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { Hono } = await import("hono");
		const lobuApp = new Hono();
		lobuApp.get("/ping", (c) => c.text("lobu-pong"));
		const wrapper = buildWrapperApp({} as never, lobuApp);

		const lobuRes = await wrapper.request("/lobu/ping");
		expect(lobuRes.status).toBe(200);
		expect(await lobuRes.text()).toBe("lobu-pong");

		const mainRes = await wrapper.request("/health");
		expect(mainRes.status).toBe(200);
		expect(await mainRes.text()).toBe("main-ok");
	});

	it("skips the /lobu mount when lobuApp is null", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const wrapper = buildWrapperApp({} as never, null);

		const lobuRes = await wrapper.request("/lobu/ping");
		expect(lobuRes.status).toBe(404);
	});

	it("injects env onto c.env without dropping adapter fields", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { Hono } = await import("hono");
		const lobuApp = new Hono();
		// Probe runs against the lobuApp so it sees the wrapper's middleware.
		lobuApp.get("/probe", (c) => {
			// env was merged: app secrets are visible
			const seenSecret = (c.env as { SECRET?: string }).SECRET;
			// adapter field was preserved: `incoming` still set when the runner
			// injects it (we set a fake below to prove Object.assign doesn't drop it)
			const incoming = (c.env as { incoming?: unknown }).incoming;
			return c.json({ seenSecret, hasIncoming: incoming !== undefined });
		});
		const wrapper = buildWrapperApp({ SECRET: "shh" } as never, lobuApp);

		// Hono's `request()` helper doesn't simulate the Node adapter's
		// `c.env.incoming`. Bind an `incoming` field via a one-shot middleware
		// BEFORE the wrapper's stack runs to mimic what @hono/node-server does.
		const outer = new Hono();
		outer.use("*", async (c, next) => {
			if (!c.env) c.env = {};
			(c.env as { incoming?: unknown }).incoming = {
				socket: { remoteAddress: "127.0.0.1" },
			};
			return next();
		});
		outer.route("/", wrapper);

		const res = await outer.request("/lobu/probe");
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			seenSecret: string;
			hasIncoming: boolean;
		};
		expect(body.seenSecret).toBe("shh");
		expect(body.hasIncoming).toBe(true);
	});

	it("stashes peer remote address into c.var before env-inject runs", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { Hono } = await import("hono");
		const lobuApp = new Hono();
		lobuApp.get("/peer", (c) => c.text(c.get("peerRemoteAddress") ?? "none"));
		const wrapper = buildWrapperApp({} as never, lobuApp);

		const outer = new Hono();
		outer.use("*", async (c, next) => {
			if (!c.env) c.env = {};
			(c.env as { incoming?: unknown }).incoming = {
				socket: { remoteAddress: "10.0.0.1" },
			};
			return next();
		});
		outer.route("/", wrapper);

		const res = await outer.request("/lobu/peer");
		expect(await res.text()).toBe("10.0.0.1");
	});

	it("suppresses ONLY the draining readiness 503; other health 5xx still report", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { default: logger } = await import("../utils/logger");
		const { Hono } = await import("hono");
		const captureMessage = logger.error as ReturnType<typeof vi.fn>;
		const exporter = new InMemorySpanExporter();
		await shutdownTracing();
		initTracing({ serviceName: "readiness-drain-test", spanProcessors: [new SimpleSpanProcessor(exporter)] });
		const readinessSpan = () => {
			const span = exporter.getFinishedSpans().find((s) => s.attributes["http.route"] === "/health/ready");
			exporter.reset();
			return span;
		};
		try {
			// Expected deploy-drain shape → neither logged nor recorded as an
			// error span (was LOBU-BACKEND-X noise, then an issue per rollout).
			const draining = buildWrapperApp({} as never, new Hono());
			draining.get("/health/ready", (c) =>
				c.json({ status: "draining", service: "lobu-api" }, 503),
			);
			captureMessage.mockClear();
			const drainRes = await draining.request("/health/ready");
			expect(drainRes.status).toBe(503);
			expect(captureMessage).not.toHaveBeenCalled();
			const drainSpan = readinessSpan();
			expect(drainSpan?.status.code).not.toBe(SpanStatusCode.ERROR);
			expect(drainSpan?.attributes["error.fingerprint"]).toBeUndefined();

			// Same endpoint, non-draining body (e.g. DB unreachable) → still reports.
			const broken = buildWrapperApp({} as never, new Hono());
			broken.get("/health/ready", (c) =>
				c.json({ status: "error", error: "db unreachable" }, 503),
			);
			captureMessage.mockClear();
			const brokenRes = await broken.request("/health/ready");
			expect(brokenRes.status).toBe(503);
			expect(captureMessage).toHaveBeenCalled();
			expect(readinessSpan()?.status.code).toBe(SpanStatusCode.ERROR);
		} finally {
			await shutdownTracing();
		}
	});

	it("records a read its caller left as a 499, not a reported 5xx; a write that failed after it left, or a delivered 5xx, still reports", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { routeFailure } = await import("../diagnostics");
		const { default: logger } = await import("../utils/logger");
		const { Hono } = await import("hono");
		const captureMessage = logger.error as ReturnType<typeof vi.fn>;
		const exporter = new InMemorySpanExporter();
		await shutdownTracing();
		initTracing({ serviceName: "caller-left-test", spanProcessors: [new SimpleSpanProcessor(exporter)] });
		const httpResponseLogs = () =>
			captureMessage.mock.calls.filter(([record]) => record?.source === "http_response");
		const requestSpan = () => {
			const span = exporter.getFinishedSpans().find((s) => s.kind === SpanKind.SERVER);
			exporter.reset();
			return span;
		};
		try {
			// A read-tier tool runs under the request's signal and fails with a
			// 5xx once its caller disconnects (manage_entity's source read).
			const app = new Hono();
			// The route answers its 5xx either by returning it or by throwing it
			// with its cause (`routeFailure`); both report the same way.
			const answer = (c: Context, thrown: boolean, error: string) => {
				const response = c.json({ error }, 500);
				if (thrown) throw routeFailure(c, response, new Error(error));
				return response;
			};
			for (const thrown of [false, true]) {
				const app = new Hono();
				app.get("/source-read", async (c) => {
					const signal = c.req.raw.signal;
					if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
					return answer(c, thrown, "Source record read exceeded the deadline");
				});
				app.get("/delivered", (c) => answer(c, thrown, "db unreachable"));
				// A write's database work does not follow the request's signal.
				app.post("/write", async (c) => {
					const signal = c.req.raw.signal;
					if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
					throw routeFailure(c, c.json({ error: "persist failed" }, 500), new Error("pool exhausted"));
				});
				const wrapper = buildWrapperApp({} as never, app);

				captureMessage.mockClear();
				const caller = new AbortController();
				const abandoned = wrapper.request("/lobu/source-read", { signal: caller.signal });
				caller.abort();
				// Nobody receives the status: it is recorded as the caller's 499, not a 500.
				expect((await abandoned).status).toBe(499);
				expect(captureMessage).not.toHaveBeenCalled();
				const abandonedSpan = requestSpan();
				expect(abandonedSpan?.attributes["http.response.status_code"]).toBe(499);
				expect(abandonedSpan?.status.code).not.toBe(SpanStatusCode.ERROR);
				expect(abandonedSpan?.attributes["error.fingerprint"]).toBeUndefined();

				// A write that failed after its caller left still failed: one record.
				captureMessage.mockClear();
				const writer = new AbortController();
				const write = wrapper.request("/lobu/write", { method: "POST", signal: writer.signal });
				writer.abort();
				expect((await write).status).toBe(500);
				expect(captureMessage.mock.calls.map(([record]) => record?.source)).toEqual(["route_failure"]);
				expect(requestSpan()?.attributes).toMatchObject({
					"http.response.status_code": 500, "exception.type": "Error", "exception.message": "pool exhausted",
				});

				// A 5xx delivered to a caller that is still waiting reports once.
				captureMessage.mockClear();
				expect((await wrapper.request("/lobu/delivered")).status).toBe(500);
				expect(captureMessage).toHaveBeenCalledTimes(1);
				expect(httpResponseLogs()).toHaveLength(thrown ? 0 : 1);
				expect(requestSpan()?.status.code).toBe(SpanStatusCode.ERROR);
			}
		} finally {
			await shutdownTracing();
		}
	});

	it("names a bare 5xx by its route, not the requested path, and keeps the path as a field", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { default: logger } = await import("../utils/logger");
		const { Hono } = await import("hono");
		const captureMessage = logger.error as ReturnType<typeof vi.fn>;
		const app = new Hono();
		app.get("/records/:id", (c) => c.text("Temporarily unavailable", 503));
		app.get("*", (c) => c.text("Temporarily unavailable", 503));
		const wrapper = buildWrapperApp({} as never, app);
		captureMessage.mockClear();
		for (const path of ["/records/a%3A1", "/records/b%3A2", "/brand/q1", "/person/q2"]) {
			expect((await wrapper.request(`/lobu${path}`)).status).toBe(503);
		}
		const logged = captureMessage.mock.calls
			.filter(([record]) => record?.source === "http_response")
			.map(([record, message]) => [message, record.path]);
		expect(logged).toEqual([
			["HTTP 503 from GET /lobu/records/:id", "/lobu/records/a%3A1"],
			["HTTP 503 from GET /lobu/records/:id", "/lobu/records/b%3A2"],
			["HTTP 503 from GET /lobu/*", "/lobu/brand/q1"],
			["HTTP 503 from GET /lobu/*", "/lobu/person/q2"],
		]);
	});

	it("answers a route that reached the closed database with the shutdown 503 and no error log", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { DbClosedError } = await import("../db/client");
		const { default: logger } = await import("../utils/logger");
		const { Hono } = await import("hono");
		const captureMessage = logger.error as ReturnType<typeof vi.fn>;
		const app = new Hono();
		app.get("/closed", () => { throw new DbClosedError(); });
		captureMessage.mockClear();
		expect((await buildWrapperApp({} as never, app).request("/lobu/closed")).status).toBe(503);
		expect(captureMessage).not.toHaveBeenCalled();
	});

	it("does NOT double-report when onError fires after post-response middleware", async () => {
		const { buildWrapperApp } = await import("../server-lifecycle");
		const { default: logger } = await import("../utils/logger");
		const { Hono } = await import("hono");
		const captureMessage = logger.error as ReturnType<typeof vi.fn>;
		captureMessage.mockClear();

		const lobuApp = new Hono();
		lobuApp.get("/boom", () => {
			throw new Error("thrown");
		});
		const wrapper = buildWrapperApp({} as never, lobuApp);

		await wrapper.request("/lobu/boom");
		// onError marks the request as reported via markErrorReported BEFORE
		// the post-response middleware runs; the latter must skip the 5xx path.
		const diagnostics = captureMessage.mock.calls.filter(([record]) =>
			record?.source === "app_onError" || record?.source === "http_response");
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0][0].source).toBe("app_onError");
	});
});

describe("shutdown ordering (live drain)", () => {
	// The integration suite shares one module graph (`isolate: false`), so a
	// real SIGTERM here would leave the process-wide shutdown flag and the
	// `process.exit` spy in place for every later file in the shard. A leaked
	// flag makes `/api/workers/poll` stop holding and answer
	// `next_poll_seconds: 10`, turning each device action in a later browser
	// test into a ~10s wait.
	let signalListeners: NodeJS.SignalsListener[] = [];
	beforeEach(() => {
		signalListeners = [...process.listeners("SIGTERM"), ...process.listeners("SIGINT")];
	});
	afterEach(() => {
		vi.restoreAllMocks();
		for (const signal of ["SIGTERM", "SIGINT"] as const) {
			for (const listener of process.listeners(signal)) {
				if (!signalListeners.includes(listener)) process.removeListener(signal, listener);
			}
		}
	});

	const deferred = () => {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	};

	// Boots the real lifecycle with teardown steps recorded in `events`.
	async function bootLifecycle(
		lobuApp: unknown,
		env: Record<string, string>,
		events: string[],
		closeDb: () => Promise<void> = async () => {},
		extraTeardown: Array<() => Promise<void>> = [],
	) {
		const lifecycleState = await import("../lifecycle-state");
		let shuttingDown = false;
		vi.spyOn(lifecycleState, "markShuttingDown").mockImplementation(() => {
			shuttingDown = true;
		});
		vi.spyOn(lifecycleState, "isShuttingDown").mockImplementation(() => shuttingDown);
		const eventStreamsEnd = new AbortController();
		vi.spyOn(lifecycleState, "endEventStreams").mockImplementation(() => eventStreamsEnd.abort());
		vi.spyOn(lifecycleState, "eventStreamsEndSignal").mockImplementation(() => eventStreamsEnd.signal);
		const { shutdownDb } = await import("../db/client");
		const { stopLobuGateway } = await import("../lobu/gateway");
		vi.mocked(stopLobuGateway).mockImplementation(async () => {
			events.push("gateway-stopped");
		});
		vi.mocked(shutdownDb).mockImplementation(async () => {
			await closeDb();
			events.push("db-closed");
		});
		const exited = new Promise<void>((resolve) => {
			vi.spyOn(process, "exit").mockImplementation((() => {
				events.push("exit");
				resolve();
				return undefined as never;
			}) as never);
		});
		gwAppSlot.app = lobuApp;
		const port = await new Promise<number>((resolve, reject) => {
			const scout = net.createServer();
			scout.on("error", reject);
			scout.listen(0, "127.0.0.1", () => {
				const { port } = scout.address() as net.AddressInfo;
				scout.close(() => resolve(port));
			});
		});
		// This harness replaces boot collaborators so shutdown can deliberately
		// close the real pool. Cold-process bootstrap tests cover real auth init.
		const auth = await import("../auth");
		vi.spyOn(auth, "createAuth").mockResolvedValue({
			$context: Promise.resolve({}),
			api: { getSession: async () => null },
		} as never);
		const { createServerLifecycle } = await import("../server-lifecycle");
		await createServerLifecycle({
			mode: "postgres",
			env: env as never,
			host: "127.0.0.1",
			port,
			databaseReadiness: async () => {},
			extraTeardown,
		}).start();
		return { port, exited };
	}

	// A sync run claimed by `workerId`, as the worker holds it while delivering.
	async function insertClaimedSyncRun(workerId: string, slug: string): Promise<number> {
		const sql = getTestDb();
		const org = await createTestOrganization();
		const [connection] = await sql`
			INSERT INTO connections (organization_id, connector_key, status, visibility, slug, created_at, updated_at)
			VALUES (${org.id}, 'chrome', 'active', 'org', ${slug}, NOW(), NOW()) RETURNING id`;
		const [run] = await sql`
			INSERT INTO runs (organization_id, run_type, connection_id, connector_key, connector_version,
				status, claimed_by, claimed_at, created_at)
			VALUES (${org.id}, 'sync', ${connection.id}, 'chrome', '0.2.0', 'running', ${workerId}, NOW(), NOW())
			RETURNING id`;
		return Number(run.id);
	}

	// The real completion handler, mounted once on the shared main app. The next
	// `failingCompletions` requests reach the database after shutdown closed it.
	const completion = { failing: 0, requests: 0, mounted: false };
	async function mountWorkerCompletion() {
		if (completion.mounted) return;
		completion.mounted = true;
		const { app: mainApp } = await import("../index");
		const { completeWorkerJob } = await import("../worker-api");
		const { DbClosedError } = await import("../db/client");
		mainApp.post("/api/workers/complete", (c) => {
			completion.requests++;
			if (completion.failing > 0) {
				completion.failing--;
				throw new DbClosedError();
			}
			return completeWorkerJob(c as never);
		});
	}

	function postRaw(port: number, path: string, body: unknown) {
		return new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
			const req = http.request(
				{ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json" } },
				(res) => {
					res.resume();
					res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
				},
			);
			req.on("error", reject);
			req.end(JSON.stringify(body));
		});
	}

	it(
		"refuses new work and drains the in-flight request before gateway/db teardown",
		async () => {
			const events: string[] = [];
			const { Hono } = await import("hono");
			const lobuApp = new Hono();
			const slowHandler = (c: {
				json: (body: Record<string, string>) => unknown;
			}) => {
				events.push("inflight-start");
				return new Promise<{ ok: string }>((resolve) =>
					setTimeout(() => resolve({ ok: "slow" }), 700),
				).then((body) => {
					events.push("inflight-done");
					return c.json(body);
				});
			};
			lobuApp.get("/slow", slowHandler);
			lobuApp.post("/slow", slowHandler);
			const { port, exited } = await bootLifecycle(lobuApp, {}, events, async () => {}, [
				async () => {
					events.push("extra-teardown");
				},
			]);

			let inflightError: unknown = null;
			const inflight = new Promise<{ status: number }>((resolveInflight) => {
				const req = http.request(
					{ host: "127.0.0.1", port, path: "/lobu/slow", method: "GET" },
					(res) => {
						res.resume();
						res.on("end", () => resolveInflight({ status: res.statusCode ?? 0 }));
					},
				);
				req.on("error", (err: NodeJS.ErrnoException) => {
					inflightError = err;
					resolveInflight({ status: 599 });
				});
				req.end();
			});
			// Wait until THIS request is being handled before signalling — no
			// other traffic has run, so "inflight-start" can only be ours.
			await vi.waitFor(
				() => expect(events).toContain("inflight-start"),
				{ timeout: 3_000 },
			);

			process.emit("SIGTERM");

			// A brand-new connection must be refused once the listener closed —
			// and crucially BEFORE db teardown severs the dependency it would
			// have needed (the drain-phase CONNECTION_ENDED 500 regression).
			const probeOnce = (): Promise<string> =>
				new Promise((resolve) => {
					const socket = net.connect({ port, host: "127.0.0.1" });
					const timer = setTimeout(() => {
						socket.destroy();
						resolve("timeout");
					}, 250);
					socket.on("connect", () => {
						clearTimeout(timer);
						socket.destroy();
						resolve("connected");
					});
					socket.on("error", (err: NodeJS.ErrnoException) => {
						clearTimeout(timer);
						resolve(err.code ?? "error");
					});
				});
			let refusal = "still-accepting";
			for (let i = 0; i < 200 && !events.includes("exit"); i++) {
				refusal = await probeOnce();
				if (refusal !== "connected") break;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			events.push(`new-conn:${refusal}`);
			expect(refusal).not.toBe("connected");

			const inflightRes = await inflight;
			expect(
				inflightRes.status,
				JSON.stringify({
					events,
					err: inflightError
						? {
								msg: (inflightError as Error).message,
								code: (inflightError as NodeJS.ErrnoException).code,
							}
						: null,
				}),
			).toBe(200);
			await exited;

			const indexOfEvent = (name: string): number => {
				const idx = events.findIndex(
					(event) => event === name || event.startsWith(`${name}:`),
				);
				expect(idx >= 0, `missing ${name} in ${JSON.stringify(events)}`).toBe(
					true,
				);
				return idx;
			};
			// The in-flight request finished on its own terms, then — and only
			// then — the dependency teardown ran; nothing was served after the
			// dependencies were gone.
			expect(indexOfEvent("inflight-done")).toBeLessThan(
				indexOfEvent("gateway-stopped"),
			);
			expect(indexOfEvent("new-conn")).toBeLessThan(
				indexOfEvent("db-closed"),
			);
			expect(indexOfEvent("gateway-stopped")).toBeLessThan(
				indexOfEvent("db-closed"),
			);
			expect(indexOfEvent("db-closed")).toBeLessThan(
				indexOfEvent("extra-teardown"),
			);
			expect(events[events.length - 1]).toBe("exit");
			vi.restoreAllMocks();
			expect((await import("../lifecycle-state")).isShuttingDown()).toBe(false);
		},
		20_000,
	);

	it("keeps an idle connection open longer than the proxy in front of it does", async () => {
		// Traefik, the chart's default ingress, reuses an upstream connection for
		// up to 90s. If this server closes it first, a POST sent on it at that
		// moment is reset and answered 502, because a proxy cannot safely retry it.
		const { Hono } = await import("hono");
		const { port, exited } = await bootLifecycle(new Hono(), {}, []);
		const response = await postRaw(port, "/lobu/anything", {});
		expect(Number(/timeout=(\d+)/.exec(String(response.headers["keep-alive"]))?.[1])).toBeGreaterThan(90);
		process.emit("SIGTERM");
		await exited;
	}, 20_000);

	it(
		"stops admitting queue work at SIGTERM while active work and HTTP requests drain",
		async () => {
			const { RunsQueue } = await import("../gateway/infrastructure/queue/runs-queue");
			const queue = new RunsQueue();
			await queue.start();
			const events: string[] = [];
			const finishJob = deferred();
			const finishRequest = deferred();
			const requestStarted = deferred();
			const { Hono } = await import("hono");
			const app = new Hono();
			app.get("/queue-drain", async (c) => {
				requestStarted.resolve();
				await finishRequest.promise;
				return c.json({ ok: true });
			});
			const { port, exited } = await bootLifecycle(app, {}, events, async () => {}, [() => queue.stop()]);
			const request = fetch(`http://127.0.0.1:${port}/lobu/queue-drain`);
			const handled: string[] = [];
			const lane = "internal:shutdown-admission";
			const survivors: Array<{ child: ReturnType<typeof spawn>; closed: Promise<number | null> }> = [];
			let firstId = "";
			try {
				await requestStarted.promise;
				firstId = await queue.send(lane, { tag: "active" });
				await queue.work<{ tag: string }>(lane, async (job) => {
					handled.push(job.data.tag);
					if (job.data.tag === "active") await finishJob.promise;
				});
				await vi.waitFor(() => expect(handled).toEqual(["active"]));
				process.emit("SIGTERM");
				const pendingId = await queue.send(lane, { tag: "after-signal" });
				const otherId = await queue.send(lane, { tag: "also-after-signal" });
				finishJob.resolve();
				const sql = getTestDb();
				await vi.waitFor(async () => {
					const [row] = await sql`SELECT status FROM runs WHERE id = ${firstId}`;
					expect(row.status).toBe("completed");
				});
				await new Promise((resolve) => setTimeout(resolve, 250));
				const [pending] = await sql`SELECT status, attempts, claimed_by FROM runs WHERE id = ${pendingId}`;
				expect(pending).toMatchObject({ status: "pending", attempts: 0, claimed_by: null });
				expect(handled).toEqual(["active"]);
				expect(events).not.toContain("gateway-stopped");
				// Two other processes keep their own readiness state and consume the
				// durable work while this process is still draining its HTTP request.
				const moduleUrl = new URL("../gateway/infrastructure/queue/runs-queue.ts", import.meta.url).href;
				const script = `
					const { RunsQueue } = await import(${JSON.stringify(moduleUrl)});
					const queue = new RunsQueue();
					await queue.start();
					const release = new Promise(resolve => process.stdin.once('data', resolve));
					process.once('SIGTERM', async () => { await queue.stop(); process.exit(0); });
					await queue.work(${JSON.stringify(lane)}, async () => { await release; });
				`;
				for (let i = 0; i < 2; i++) {
					const child = spawn("bun", ["-e", script], { env: process.env, stdio: ["pipe", "ignore", "ignore"] });
					const closed = new Promise<number | null>((resolve) => {
						child.once("error", () => resolve(-1));
						child.once("exit", resolve);
					});
					survivors.push({ child, closed });
				}
				await vi.waitFor(async () => {
					const rows = await sql`SELECT status, claimed_by FROM runs WHERE id IN (${pendingId}, ${otherId})`;
					expect(rows.map((row) => row.status)).toEqual(["claimed", "claimed"]);
					expect(new Set(rows.map((row) => row.claimed_by)).size).toBe(2);
				}, { timeout: 5000 });
				for (const { child } of survivors) child.stdin?.end("finish");
				await vi.waitFor(async () => {
					const rows = await sql`SELECT status, attempts FROM runs WHERE id IN (${pendingId}, ${otherId})`;
					expect(rows).toHaveLength(2);
					for (const row of rows) expect(row).toMatchObject({ status: "completed", attempts: 0 });
				});
			} finally {
				for (const { child } of survivors) {
					if (!child.stdin?.writableEnded) child.stdin?.end("finish");
					child.kill("SIGTERM");
				}
				await Promise.all(survivors.map(({ closed }) => closed));
				finishJob.resolve();
				finishRequest.resolve();
				expect((await request).status).toBe(200);
				await exited;
				await queue.stop();
			}
		},
		20_000,
	);

	it(
		"hands back a database claim that finishes after SIGTERM without starting its handler",
		async () => {
			const { RunsQueue } = await import("../gateway/infrastructure/queue/runs-queue");
			const queue = new RunsQueue();
			await queue.start();
			const events: string[] = [];
			const { Hono } = await import("hono");
			const { exited } = await bootLifecycle(new Hono(), { SHUTDOWN_READINESS_DRAIN_MS: "1000" }, events, async () => {}, [() => queue.stop()]);
			const sql = getTestDb();
			const locked = deferred();
			const unlock = deferred();
			const lockKey = 21137215;
			const lane = "internal:shutdown-claim-race";
			const handled: string[] = [];
			await sql.unsafe(`CREATE FUNCTION test_block_shutdown_claim() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					IF NEW.queue_name = 'internal:shutdown-claim-race' AND NEW.status = 'claimed' THEN
						PERFORM pg_advisory_xact_lock(21137215);
					END IF;
					RETURN NEW;
				END $$`);
			await sql.unsafe(`CREATE TRIGGER test_block_shutdown_claim BEFORE UPDATE ON runs
				FOR EACH ROW EXECUTE FUNCTION test_block_shutdown_claim()`);
			const heldLock = sql.begin(async (tx) => {
				await tx`SELECT pg_advisory_xact_lock(${lockKey})`;
				locked.resolve();
				await unlock.promise;
			});
			try {
				await locked.promise;
				const id = await queue.send(lane, { tag: "racing-claim" });
				await queue.work<{ tag: string }>(lane, async (job) => { handled.push(job.data.tag); });
				await vi.waitFor(async () => {
					const [row] = await sql`SELECT count(*)::int AS count FROM pg_locks
						WHERE locktype = 'advisory' AND objid = ${lockKey}::oid AND NOT granted`;
					expect(row.count).toBe(1);
				});
				process.emit("SIGTERM");
				unlock.resolve();
				await heldLock;
				await vi.waitFor(async () => {
					const [row] = await sql`SELECT count(*)::int AS count FROM pg_locks
						WHERE locktype = 'advisory' AND objid = ${lockKey}::oid`;
					expect(row.count).toBe(0);
				});
				await new Promise((resolve) => setTimeout(resolve, 250));
				const [row] = await sql`SELECT status, attempts, claimed_by FROM runs WHERE id = ${id}`;
				expect(row).toMatchObject({ status: "pending", attempts: 0, claimed_by: null });
				expect(handled).toEqual([]);
			} finally {
				unlock.resolve();
				await heldLock;
				await exited;
				await queue.stop();
				await sql.unsafe("DROP TRIGGER test_block_shutdown_claim ON runs");
				await sql.unsafe("DROP FUNCTION test_block_shutdown_claim()");
			}
		},
		20_000,
	);

	it(
		"closes a worker's kept-alive connection so its completion cannot reach pool teardown",
		async () => {
			// Node's `server.close()` never ends a connection that was busy when it
			// ran. On the 2026-11-12 rollout a worker kept sending over such a
			// connection, and both attempts of a sync completion got 500
			// CONNECTION_ENDED from the closing pool.
			const sql = getTestDb();
			const workerId = "synthetic-draining-worker";
			const runId = await insertClaimedSyncRun(workerId, "synthetic-drain");

			// Teardown closes the real pool while another request's transaction
			// keeps it open, as in production, and holds there.
			const db = await vi.importActual<typeof import("../db/client")>("../db/client");
			const poolClosing = deferred();
			const releaseTeardown = deferred();
			const closeDb = async () => {
				const open = deferred();
				const inflight = db.getDb().begin(async (tx) => {
					await tx`SELECT 1`;
					open.resolve();
					await releaseTeardown.promise;
				});
				await open.promise;
				const closed = db.shutdownDb();
				poolClosing.resolve();
				await Promise.all([inflight, closed]);
			};
			const { Hono } = await import("hono");
			await mountWorkerCompletion();
			const busy = deferred();
			const lobuApp = new Hono();
			lobuApp.post("/busy", async (c) => {
				busy.resolve();
				await new Promise((resolve) => setTimeout(resolve, 300));
				return c.json({ ok: true });
			});
			const { port, exited } = await bootLifecycle(lobuApp, { HTTP_CLOSE_TIMEOUT_MS: "1000" }, [], closeDb);
			const baseUrl = `http://127.0.0.1:${port}`;

			// The worker's fetch pool keeps this connection and, once it is idle,
			// reuses it for the completion below.
			const busyResponse = fetch(`${baseUrl}/lobu/busy`, { method: "POST" });
			await busy.promise;
			process.emit("SIGTERM");
			try {
				await (await busyResponse).arrayBuffer();
				await poolClosing.promise;
				const client = new WorkerClient({ apiUrl: baseUrl, workerId, capabilities: {} });
				const delivery = await client
					.complete({ run_id: runId, worker_id: workerId, status: "failed", error_message: "synthetic failure" })
					.then(() => null, (error: unknown) => error);
				// The connection is gone, so the worker's retry opens a new one that the
				// Service routes to a ready replica; nothing reached the closing pool.
				expect(delivery, String(delivery)).toBeInstanceOf(TypeError);
				expect((delivery as { cause?: { code?: string } }).cause?.code).toBe("ECONNREFUSED");
				const [after] = await sql`SELECT status FROM runs WHERE id = ${runId}`;
				expect(after.status).toBe("running");
			} finally {
				releaseTeardown.resolve();
				await exited;
				// Later suites in this shard share the pool module.
				await db.closeDbSingleton();
			}
		},
		20_000,
	);

	it(
		"answers a request that reaches the server after database shutdown with a retriable 503 and does not reopen the pool",
		async () => {
			// A request still on an open connection after teardown closed the pools
			// used to be served by a freshly re-created pool on an exiting process,
			// or got a 500 from the route's own catch.
			const sql = getTestDb();
			const workerId = "synthetic-late-worker";
			const runId = await insertClaimedSyncRun(workerId, "synthetic-late");
			const db = await vi.importActual<typeof import("../db/client")>("../db/client");
			await mountWorkerCompletion();
			const { Hono } = await import("hono");
			const { port, exited } = await bootLifecycle(new Hono(), {}, []);
			await db.shutdownDb();
			try {
				completion.requests = 0;
				const late = await postRaw(port, "/api/workers/complete",
					{ run_id: runId, worker_id: workerId, status: "failed", error_message: "synthetic failure" });
				expect(late.status).toBe(503);
				expect(late.headers["retry-after"]).toBe("1");
				expect(late.headers.connection).toBe("close");
				// Refused before the route ran, and no pool was opened for it.
				expect(completion.requests).toBe(0);
				expect(() => db.getDb()).toThrow(db.DbClosedError);
				expect(() => db.getLockDb()).toThrow(db.DbClosedError);
				const [after] = await sql`SELECT status FROM runs WHERE id = ${runId}`;
				expect(after.status).toBe("running");
			} finally {
				await db.closeDbSingleton();
				process.emit("SIGTERM");
				await exited;
			}
		},
		20_000,
	);

	it(
		"delivers a completion exactly once through retriable shutdown 503s and stops at a 4xx",
		async () => {
			const sql = getTestDb();
			const workerId = "synthetic-retrying-worker";
			const runId = await insertClaimedSyncRun(workerId, "synthetic-retry");
			await mountWorkerCompletion();
			const { Hono } = await import("hono");
			const { port, exited } = await bootLifecycle(new Hono(), {}, []);
			const client = new WorkerClient({ apiUrl: `http://127.0.0.1:${port}`, workerId, capabilities: {} });
			const fast = { backoffMs: 1 };
			const payload = { run_id: runId, worker_id: workerId, status: "failed" as const, error_message: "synthetic failure" };
			try {
				// Two attempts reach a replica whose database already shut down.
				completion.failing = 2;
				completion.requests = 0;
				await completeSyncOnce(client, payload, fast);
				expect(completion.requests).toBe(3);
				const [landed] = await sql`SELECT status, error_message, completed_at FROM runs WHERE id = ${runId}`;
				expect(landed.status).toBe("failed");
				expect(landed.error_message).toBe("synthetic failure");

				// A repeat of a delivery that already landed is fenced, not re-applied.
				completion.requests = 0;
				await completeSyncOnce(client, payload, fast);
				expect(completion.requests).toBe(1);
				const [repeat] = await sql`SELECT completed_at FROM runs WHERE id = ${runId}`;
				expect(repeat.completed_at).toEqual(landed.completed_at);

				// A 4xx is the gateway's answer: surfaced after one attempt.
				const rejectedRunId = await insertClaimedSyncRun(workerId, "synthetic-rejected");
				completion.requests = 0;
				const rejected = await completeSyncOnce(client, {
					run_id: rejectedRunId, worker_id: workerId, status: "success",
					checkpoint: { source_ack: { binding_id: "", epoch: "", records: [] } },
				}, fast).then(() => null, (error: unknown) => error);
				expect((rejected as { status?: number } | null)?.status, String(rejected)).toBe(400);
				expect(completion.requests).toBe(1);
				const [untouched] = await sql`SELECT status FROM runs WHERE id = ${rejectedRunId}`;
				expect(untouched.status).toBe("running");
			} finally {
				completion.failing = 0;
				process.emit("SIGTERM");
				await exited;
			}
		},
		20_000,
	);

	it.each(["SIGTERM", "SIGINT"] as const)(
		"%s ends every open event stream so shutdown waits only for real requests",
		async (signal) => {
			// An open stream used to hold the listener until the whole close budget
			// ran out. Each stream must also END rather than break: EventSource and
			// the MCP client reconnect either way, but a broken one is an error.
			const { cleanupTestDatabase } = await import("./setup/test-db");
			await cleanupTestDatabase();
			const org = await createTestOrganization({ visibility: "public" });
			const workspace = await vi.importActual<typeof import("../workspace")>("../workspace");
			await workspace.initWorkspaceProvider();
			const { createAgentApi } = await import("../gateway/routes/public/agent");
			const { SseManager } = await import("../gateway/services/sse-manager");
			const { generateWorkerTokenWithExpiry } = await import("@lobu/core");
			const { mcpSessionMap } = await import("../mcp-session-state");
			const sseManager = new SseManager();
			const conversationId = "synthetic-conversation";
			const lobuApp = createAgentApi({
				queueProducer: {} as never,
				sessionManager: {
					async getSession() {
						return { conversationId, agentId: "synthetic-agent", userId: "synthetic-user", organizationId: org.id };
					},
				} as never,
				sseManager,
				publicGatewayUrl: "http://localhost",
				artifactStore: {} as never,
			});
			// `../index` is replaced in this suite, so mount its real handlers.
			const { app: mainApp } = await import("../index");
			const { publicRestEventsStream } = await import("../rest-api");
			const { handleMcp } = await import("../mcp-handler");
			const { mcpAuth } = await import("../auth/middleware");
			mainApp.get("/api/:orgSlug/public/events", publicRestEventsStream);
			mainApp.all("/mcp/:orgSlug", mcpAuth, handleMcp);
			const slowStarted = deferred();
			lobuApp.get("/slow", async (c) => {
				slowStarted.resolve();
				await new Promise((resolve) => setTimeout(resolve, 300));
				return c.json({ ok: true });
			});
			const events: string[] = [];
			const { port, exited } = await bootLifecycle(lobuApp, { HTTP_CLOSE_TIMEOUT_MS: "8000" }, events);
			const baseUrl = `http://127.0.0.1:${port}`;
			// Like a proxy: the connection stays open after a response ends.
			const agent = new http.Agent({ keepAlive: true });
			const open = (path: string, headers: Record<string, string> = {}) => {
				let ended!: (outcome: string) => void;
				const outcome = new Promise<string>((resolve) => { ended = resolve; });
				const connected = new Promise<number>((resolve, reject) => {
					http.get(`${baseUrl}${path}`, { agent, headers: { accept: "text/event-stream", ...headers } }, (res) => {
						res.on("error", (error) => ended(`error: ${error.message}`));
						res.on("end", () => ended("ended"));
						res.resume();
						resolve(res.statusCode ?? 0);
					}).on("error", reject);
				});
				return { connected, outcome };
			};
			const initialize = await fetch(`${baseUrl}/mcp/${org.slug}`, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
				body: JSON.stringify({
					jsonrpc: "2.0", id: 1, method: "initialize",
					params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "shutdown-test", version: "1" } },
				}),
			});
			await initialize.arrayBuffer();
			const { token: workerToken } = generateWorkerTokenWithExpiry("synthetic-user", conversationId, "synthetic-deployment", {
				channelId: "synthetic-channel", agentId: "synthetic-agent", organizationId: org.id,
			});
			const streams = {
				invalidation: open(`/api/${org.slug}/public/events`),
				mcp: open(`/mcp/${org.slug}`, { "mcp-session-id": initialize.headers.get("mcp-session-id") ?? "" }),
				agent: open("/lobu/api/v1/agents/synthetic-session/events", { authorization: `Bearer ${workerToken}` }),
			};
			for (const [name, stream] of Object.entries(streams)) {
				expect(await stream.connected, name).toBe(200);
			}
			await vi.waitFor(() => expect(sseManager.connectionCount(conversationId)).toBe(1));
			const slow = fetch(`${baseUrl}/lobu/slow`);
			await slowStarted.promise;

			const startedAt = Date.now();
			process.emit(signal);
			await exited;
			const elapsedMs = Date.now() - startedAt;
			try {
				expect(Object.fromEntries(await Promise.all(
					Object.entries(streams).map(async ([name, stream]) => [name, await Promise.race([
						stream.outcome,
						new Promise<string>((resolve) => setTimeout(resolve, 250, "still open")),
					])]),
				))).toEqual({ invalidation: "ended", mcp: "ended", agent: "ended" });
				// The request in flight is still answered, and nothing waits past it.
				expect((await slow).status).toBe(200);
				if (signal === "SIGTERM") expect(elapsedMs).toBeLessThan(4_000);
				expect(events).toEqual(["gateway-stopped", "db-closed", "exit"]);
				expect(sseManager.connectionCount(conversationId)).toBe(0);
			} finally {
				agent.destroy();
				for (const entry of mcpSessionMap.values()) {
					await (entry as { transport: { close(): Promise<void> } }).transport.close();
				}
				mcpSessionMap.clear();
			}
		},
		20_000,
	);

	it("ends a relayed MCP event stream on shutdown but lets a relayed POST finish", async () => {
		// The upstream's stream has no end of its own, so the relay used to hold
		// the listener until the whole close budget ran out.
		const { McpProxy } = await import("../gateway/auth/mcp/proxy");
		const { generateWorkerToken } = await import("@lobu/core");
		const upstreamClosed: string[] = [];
		const upstream = http.createServer((req, res) => {
			res.on("close", () => {
				if (!res.writableFinished) upstreamClosed.push(req.url ?? "");
			});
			req.resume();
			if (req.url === "/silent") return;
			res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "synthetic-session" });
			if (req.method === "GET") {
				res.write(": open\n\n");
				return;
			}
			res.write("event: message\n");
			setTimeout(() => res.end('data: {"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2025-03-26"}}\n\n'), 300);
		});
		await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
		const upstreamUrl = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`;
		const { Hono } = await import("hono");
		const lobuApp = new Hono();
		lobuApp.route("/relay", new McpProxy({
			getHttpServer: async (id: string) => ({ id, upstreamUrl: `${upstreamUrl}/${id}`, internal: true }),
			getAllHttpServers: async () => new Map(),
		} as never, {}).getApp());
		const { port, exited } = await bootLifecycle(lobuApp, { HTTP_CLOSE_TIMEOUT_MS: "8000" }, []);
		const token = generateWorkerToken("synthetic-user", "synthetic-conversation", "synthetic-deployment", {
			channelId: "synthetic-channel", agentId: "synthetic-agent", organizationId: "synthetic-org",
		});
		const relay = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}/lobu/relay/${path}`, {
			...init, headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
		});
		try {
			const stream = (await relay("open")).body!.getReader();
			expect(new TextDecoder().decode((await stream.read()).value)).toBe(": open\n\n");
			// An upstream may send no headers until it has an event.
			const silent = relay("silent").then((response) => response.text());
			const post = await relay("open", {
				method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }),
			});
			const startedAt = Date.now();
			process.emit("SIGTERM");
			await exited;
			expect(Date.now() - startedAt).toBeLessThan(4_000);
			// Ended, not broken: the client reconnects without an error.
			expect((await stream.read()).done).toBe(true);
			expect(await silent).toContain("error");
			expect(await post.text()).toContain('"result"');
			await vi.waitFor(() => expect(upstreamClosed.sort()).toEqual(["/open", "/silent"]));
		} finally {
			upstream.closeAllConnections();
			await new Promise((resolve) => upstream.close(resolve));
		}
	}, 20_000);

	it.each([
		["waits for", "3000"],
		["stays bounded by", "100"],
	])(
		"shutdown %s a pipelined handler left running by the closed connection",
		async (_label, closeTimeoutMs) => {
			// Closing a connection after its first response does not cancel a second
			// request already pipelined on it, so the drain must also wait for
			// accepted handlers, within its timeout.
			const events: string[] = [];
			const first = deferred();
			const second = deferred();
			const bothStarted = deferred();
			let started = 0;
			const { Hono } = await import("hono");
			const lobuApp = new Hono();
			for (const [name, release] of [["first", first], ["second", second]] as const) {
				lobuApp.get(`/${name}`, async (c) => {
					if (++started === 2) bothStarted.resolve();
					await release.promise;
					events.push(`${name}-finished`);
					return c.text(name);
				});
			}
			const { port, exited } = await bootLifecycle(lobuApp, { HTTP_CLOSE_TIMEOUT_MS: closeTimeoutMs }, events);
			const socket = net.connect({ host: "127.0.0.1", port }).resume();
			const socketClosed = new Promise((resolve) => socket.on("close", resolve));
			socket.write(
				"GET /lobu/first HTTP/1.1\r\nHost: localhost\r\n\r\n" +
					"GET /lobu/second HTTP/1.1\r\nHost: localhost\r\n\r\n",
			);
			await bothStarted.promise;
			process.emit("SIGTERM");
			first.resolve();
			try {
				await socketClosed;
				if (closeTimeoutMs === "100") {
					await exited;
					expect(events).not.toContain("second-finished");
				} else {
					// Let the close callback's teardown run first if it does not wait.
					await new Promise((resolve) => setImmediate(resolve));
					second.resolve();
					await exited;
					expect(events.indexOf("second-finished")).toBeGreaterThanOrEqual(0);
					expect(events.indexOf("second-finished")).toBeLessThan(events.indexOf("gateway-stopped"));
				}
			} finally {
				second.resolve();
				socket.destroy();
				await exited;
			}
		},
		10_000,
	);
});
