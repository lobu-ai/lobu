/**
 * Shared server lifecycle spine.
 *
 * `server.ts` is the single entry for both backends (external Postgres and
 * local embedded Postgres); it calls into `createServerLifecycle()` so
 * middleware ordering, route mounts,
 * httpServer timeouts, shutdown sequence, and signal wiring stay identical
 * by construction. Drift between the two modes was the root cause of #948;
 * the only way to express a per-mode difference now is the four named hooks
 * on `ServerLifecycleConfig`.
 *
 * Do not add `new Hono`, `app.use`, `app.route`, `http.createServer`, or
 * `process.on('SIGTERM' | 'SIGINT', …)` to either entry — they belong here.
 */

import http from "node:http";
import v8 from "node:v8";
import { getRequestListener } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { pinoLogger } from "hono-pino";
import { context, propagation, ROOT_CONTEXT } from "@opentelemetry/api";
import { DbClosedError, isDbShutDown, shutdownDb } from "./db/client";
import { createAuth } from "./auth";
import { mountViteDev } from "./dev-vite";
import { endEventStreams, isShuttingDown, markShuttingDown } from "./lifecycle-state";
import type { Env } from "./index";
import { isAuthorizationReadOnlyToolName, app as mainApp } from "./index";
import {
	getLobuCoreServices,
	initLobuGateway,
	stopLobuGateway,
} from "./lobu/gateway";
import { startStaleRunReaper } from "./scheduled/check-stalled-executions";
import { startEmbeddedConnectorWorker } from "./scheduled/embedded-connector-worker";
import { bootTaskScheduler } from "./scheduled/jobs";
import { startConnectorRecordWorker } from "./connectors/webhook-delivery";
import { isErrorReported, markErrorReported } from "./diagnostics";
import { BootConfigError } from "./utils/errors";
import {
	createSpan,
	getCurrentSpan,
	recordError,
	runInSpanContext,
	shutdownTracing,
	SpanKind,
	traceparentHeader,
} from "@lobu/core";
import { cloudflareRayId } from "./utils/cloudflare-ray";
import logger from "./utils/logger";
import { initWorkspaceProvider } from "./workspace";

/** Requests whose thrown error app.onError already recorded on the HTTP span. */
const requestsWithRecordedError = new WeakSet<Request>();
/** The failure behind a route's own 5xx response (`routeFailure`), by request. */
const routeFailureCauses = new WeakMap<Request, unknown>();

/** A thrown error the boundary did not answer itself (see `wrapper.onError`). */
function unexpectedError(c: Context): Error | undefined {
	return c.error instanceof HTTPException || c.error instanceof DbClosedError ? undefined : c.error;
}

/** Requests answered 503 because the database pools had shut down. */
const requestsRefusedAfterDbShutdown = new WeakSet<Request>();

/**
 * The answer to a request that needs the database after shutdown closed it.
 * A 503 with `Retry-After` is retriable for every client, and closing the
 * connection sends the retry to a replica that is still serving.
 */
function dbShutDownResponse(c: Context): Response {
	requestsRefusedAfterDbShutdown.add(c.req.raw);
	c.header("Retry-After", "1");
	c.header("Connection", "close");
	return c.json({ error: "Server is shutting down" }, 503);
}

/**
 * Readiness probes intentionally 503 `{status:"draining"}` during the
 * graceful-shutdown drain (SHUTDOWN_READINESS_DRAIN_MS); recording that turns
 * every deploy rollover into an incident (LOBU-BACKEND-X). Only that exact
 * shape: a health 5xx with any other body (DB unreachable, crash) is real.
 */
async function isReadinessDrain(c: Context): Promise<boolean> {
	if (c.req.path !== "/health/ready" || c.res.status !== 503) return false;
	const body: unknown = await c.res.clone().json().catch(() => null);
	return typeof body === "object" && body !== null && (body as { status?: unknown }).status === "draining";
}

/**
 * Whether a returned 5xx is not a server failure to report: the readiness
 * drain or the shutdown refusal after the database closed. A 5xx its caller
 * left before receiving is already a 499 by the time this runs
 * (`recordCallerAbortAs499`); thrown errors still report through onError.
 */
async function isUnreportedServerStatus(c: Context): Promise<boolean> {
	return requestsRefusedAfterDbShutdown.has(c.req.raw) || (await isReadinessDrain(c));
}

/** nginx's "client closed request": the caller disconnected before the answer. */
const CLIENT_CLOSED_REQUEST = 499;

/**
 * Record a 5xx nobody received, with no failure reported for it, as a 499.
 * A read-tier tool runs under the request's signal, so the caller leaving is
 * what made it fail, and every layer already declines to report that (#4833
 * applies the rule to the tool span and failure log, `routeFailure` to a
 * cancelled read). A failure that was reported keeps its 5xx: a write that
 * failed after its caller left (its database work does not follow the
 * signal) or an unhandled throw. Runs inside the span, access log and 5xx
 * capture middleware, so all three read the status set here.
 */
function recordCallerAbortAs499(c: Context): void {
	if (c.res.status >= 500 && c.req.raw.signal.aborted && !isErrorReported(c)) {
		c.res = new Response(null, { status: CLIENT_CLOSED_REQUEST });
	}
}

type ServerMode = "postgres" | "embedded-postgres";
const HTTP_TRACE_METHODS = new Set(["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "TRACE"]);

/**
 * The span name and error scope for a request: a known method and the matched
 * route template, so neither a caller-chosen method nor a raw path is recorded.
 */
function httpSpanName(c: Context): string {
	const method = HTTP_TRACE_METHODS.has(c.req.method) ? c.req.method : "_OTHER";
	const matched = routePath(c);
	return `${method} ${matched && matched !== "*" && matched !== "/*" ? matched : "unmatched"}`;
}

interface ServerLifecycleConfig {
	mode: ServerMode;
	env: Env;
	host: string;
	port: number;
	/**
	 * Runs before workspace/gateway init. External Postgres asserts the
	 * migrations ledger matches the bundled migrations dir; the embedded
	 * backend runs them.
	 */
	databaseReadiness: () => Promise<void>;
	/**
	 * Runs after gateway + scheduler boot, before `httpServer.listen()`.
	 * Both `lobu run` backends use this for `ensureInstallOperator`
	 * (embedded always; external only with LOBU_RUN_OWNS_DB=1 — see
	 * local-bootstrap.ts).
	 */
	preListenHooks?: Array<() => Promise<void> | void>;
	/**
	 * Runs synchronously inside the `httpServer.listen()` callback, after the
	 * listener is live but before the embedded connector worker starts.
	 * Postgres uses this for the connector external-deps resolvability check.
	 */
	postListenHooks?: Array<() => void>;
	/**
	 * Runs during shutdown after the HTTP listener stops accepting work and
	 * after Lobu gateway and database-pool teardown, in declared order. The
	 * embedded backend uses this to kill the embeddings child and stop the
	 * embedded Postgres.
	 */
	extraTeardown?: Array<() => Promise<void> | void>;
}

interface ServerLifecycleHandles {
	/** Starts the listener and registers signal handlers. Resolves once listening. */
	start: () => Promise<void>;
}

/**
 * Defensive error → plain-object serializer for the top-level boot catch.
 *
 * pino's logger registers `err` / `error` serializers, but
 * `JSON.stringify(new Error('boom'))` returns `{}` because Error's own
 * properties are non-enumerable. If anything drops the pino serializer
 * config (older image, bundler tree-shake, etc.), Docker users see only
 * `"error":{}` with zero signal — exactly what #766 reported. Walk the
 * error manually so the log line always carries message + stack regardless
 * of pino config, ZodError `issues`, AggregateError children, or wrapped
 * `cause` chains.
 */
export function serializeBootError(err: unknown): Record<string, unknown> {
	if (err === null || err === undefined) return { value: String(err) };
	if (typeof err !== "object") return { value: String(err), type: typeof err };
	const e = err as Error & {
		code?: unknown;
		cause?: unknown;
		issues?: unknown;
		errors?: unknown;
	};
	const out: Record<string, unknown> = {
		type: e?.constructor?.name ?? "Error",
		message: typeof e.message === "string" ? e.message : String(e),
	};
	if (typeof e.stack === "string") out.stack = e.stack;
	if (e.code !== undefined) out.code = e.code;
	if (Array.isArray(e.issues)) out.issues = e.issues;
	if (Array.isArray(e.errors)) {
		out.errors = e.errors.map((child) => serializeBootError(child));
	}
	if (e.cause !== undefined && e.cause !== err) {
		out.cause = serializeBootError(e.cause);
	}
	return out;
}

/**
 * One-line reason for a `serializeBootError` result, never empty. A dependency
 * can reject with no value at all (embedded-postgres does on any early exit),
 * throw a primitive, or throw an error whose only signal is its `code` or
 * `cause`; each still names what happened.
 */
function describeBootError(serialized: Record<string, unknown>): string {
	if (!("message" in serialized)) {
		const value = String(serialized.value).trim();
		// Only null and undefined serialize without a `type`.
		if (serialized.type === undefined) return `boot rejected with ${value} instead of an error`;
		return value || `empty ${serialized.type}`;
	}
	const message = String(serialized.message).trim();
	const code = serialized.code === undefined ? "" : String(serialized.code);
	// An anonymous error class serializes an empty constructor name.
	const type = String(serialized.type || "Error");
	const name = code && !message.includes(code) ? `${type} [${code}]` : type;
	if (message) return `${name}: ${message}`;
	const nested = serialized.cause ??
		(Array.isArray(serialized.errors) ? serialized.errors[0] : undefined);
	return nested
		? `${name}: ${describeBootError(nested as Record<string, unknown>)}`
		: `${name} with no message`;
}

/**
 * Run from each entry's `main().catch(...)`. Prints expected configuration
 * failures cleanly; logs unexpected failures with a plain-text fallback.
 * Exits with status 1 and never returns.
 */
export function reportBootFailure(err: unknown): never {
	// Expected setup gates should not be reported as crashes.
	if (err instanceof BootConfigError) {
		process.stderr.write(`${err.message}\n`);
		process.exit(1);
	}
	const serialized = serializeBootError(err);
	logger.error(
		{ err: serialized, error: serialized },
		"Failed to start server",
	);
	process.stderr.write(
		`Failed to start server: ${describeBootError(serialized)}\n`,
	);
	if (typeof serialized.stack === "string") {
		process.stderr.write(`${serialized.stack}\n`);
	}
	process.exit(1);
}

/**
 * Build a Hono wrapper app with the canonical middleware stack and route
 * mounts. Extracted so the contract test can assert middleware ordering
 * without standing up the full lifecycle.
 *
 * Middleware order (locked):
 *   0. draining connection close  (outermost, so every response written after
 *      SIGTERM carries it, error responses included)
 *   1. peer-remote-address stash  (read `c.env.incoming.socket.remoteAddress`
 *      BEFORE the env-inject middleware replaces shared fields)
 *   2. env-inject                (`Object.assign(c.env, env)` — preserves
 *      `c.env.incoming` so the Node adapter's `getConnInfo` keeps working)
 *   3. HTTP server span           (fresh per-request trace context, so the
 *      logger below and all route work inherit its trace/span ids)
 *   4. request logger             (covers both `/lobu` and the main app)
 *   5. structured 5xx response capture (for inner-catch returns that never throw)
 *   6. caller-abort 499          (an unreported 5xx nobody received; inside
 *      3–5 so the span, access log and capture all read the 499)
 *   7. database-shutdown refusal  (503 once the pools closed for exit)
 *   8. `app.onError` for thrown exceptions
 *
 * Route mounts:
 *   - `/lobu` → `lobuApp` (only when non-null)
 *   - `/`     → `mainApp`
 */
export function buildWrapperApp(
	env: Env,
	lobuApp: Hono | null,
	mountedMainApp: Hono<{ Bindings: Env }> = mainApp,
): Hono<{ Bindings: Env }> {
	const wrapper = new Hono<{ Bindings: Env }>();

	// 0. Once shutdown starts, every response closes its connection. Node's
	// `server.close()` only ends connections that are idle when it runs; a
	// client that keeps one busy (a worker's pooled fetch connection) would
	// otherwise keep sending requests over it into gateway and pool teardown.
	// Closing it makes the client's next request open a new connection, which
	// the Service routes to a ready replica.
	wrapper.use("*", async (c, next) => {
		await next();
		if (isShuttingDown()) c.header("Connection", "close");
	});

	// 1. peer remote address stash — must run BEFORE env injection because
	// env injection mutates `c.env` and could blow away the adapter field.
	// @hono/node-server hands the request's IncomingMessage via `c.env.incoming`
	// so `getConnInfo` can read `socket.remoteAddress`. Loopback-trust endpoints
	// (e.g. `/api/local-init`) need this peer address to enforce their boundary.
	wrapper.use("*", async (c, next) => {
		const incoming = (
			c.env as
				| { incoming?: { socket?: { remoteAddress?: string } } }
				| undefined
		)?.incoming;
		const peerRemoteAddress = incoming?.socket?.remoteAddress ?? null;
		if (peerRemoteAddress) c.set("peerRemoteAddress", peerRemoteAddress);
		return next();
	});

	// 2. Env injection — `Object.assign(c.env, env)` merges the app-wide
	// config into the Hono adapter's `c.env` WITHOUT dropping adapter-set
	// fields like `incoming`. The earlier replace-strategy
	// (`c.env = env as Env`) silently broke `getConnInfo` and any other
	// helper that read those fields. When `c.env` is undefined (only happens
	// outside the Node adapter — e.g. in unit tests via `app.request()`),
	// seed it with an empty object so the merge still works.
	wrapper.use("*", async (c, next) => {
		if (!c.env) c.env = {} as Env;
		Object.assign(c.env, env);
		return next();
	});

	// 3. HTTP server span. Both mounts share a fresh request context. Accept
	// only the validated remote trace parent; ambient work and incoming baggage
	// must not leak into a request.
	wrapper.use("*", async (c, next) => {
		const traceparent = traceparentHeader(c.req.header("traceparent"));
		const parent = traceparent ? propagation.extract(ROOT_CONTEXT, { traceparent }) : ROOT_CONTEXT;
		return context.with(parent, async () => {
			const method = HTTP_TRACE_METHODS.has(c.req.method) ? c.req.method : "_OTHER";
			const span = createSpan("HTTP request", { "http.request.method": method }, SpanKind.SERVER);
			let thrown: unknown;
			let failed = false;
			try {
				await runInSpanContext(span, () => next());
			} catch (error) {
				failed = true;
				thrown = error;
				throw error;
			} finally {
				const name = httpSpanName(c);
				const route = name.slice(name.indexOf(" ") + 1);
				span?.updateName(name);
				span?.setAttributes({ "http.route": route, "http.response.status_code": c.res.status });
				const auth = c.get("authContext");
				const userId = c.get("user")?.id ?? c.get("mcpAuthInfo")?.userId ?? c.get("session")?.userId
					?? (auth?.via !== "worker_token" ? auth?.userId : undefined);
				const organizationId = c.get("organizationId") ?? auth?.organizationId;
				if (userId) span?.setAttribute("user.id", userId);
				if (organizationId) span?.setAttribute("lobu.org_id", organizationId);
				const ray = cloudflareRayId(c.req.header("cf-ray"));
				if (ray) span?.setAttribute("cf_ray", ray);
				// onError already recorded a thrown error on this span. A 5xx a route
				// answered itself records the failure it threw with the response
				// (`routeFailure`); a bare returned 5xx can only record its status.
				if (!requestsWithRecordedError.has(c.req.raw)) {
					if (failed) {
						recordError(span, thrown, { scope: name });
					} else if (c.res.status >= 500 && !(await isUnreportedServerStatus(c))) {
						recordError(
							span,
							routeFailureCauses.get(c.req.raw)
								?? { name: "HttpServerError", message: `HTTP ${c.res.status}`, httpStatus: c.res.status },
							{ scope: name },
						);
					}
				}
				span?.end();
			}
		});
	});

	// 4. Request logging belongs on the wrapper because `/lobu` and the main app
	// are sibling mounts. Putting it inside only one child silently drops the
	// other child's requests from the access log. A thrown `HTTPException` (a
	// route's own response, `routeFailure`) or `DbClosedError` (the shutdown
	// 503) is answered, not unexpected: the route logged its own failure, so
	// the access line reads as a completed request rather than a blank error.
	wrapper.use("*", pinoLogger({
		pino: logger,
		http: {
			onResLevel: (c) => (unexpectedError(c) ? "error" : "info"),
			onResMessage: (c) => unexpectedError(c)?.message || "Request completed",
		},
	}));

	// 5. Server-error capture. Two layers cover both shapes of failing route:
	//   (a) routes that throw — handled by `app.onError` below.
	//   (b) routes that try/catch internally and `return c.json(..., 500)` —
	//       the framework never sees the exception, so onError doesn't fire.
	//       This post-response middleware catches anything with status >= 500
	//       so silent 500s still reach the collector.
	// Either layer marks the request reported so we don't double-count.
	wrapper.use("*", async (c, next) => {
		await next();
		if (c.res.status >= 500 && !isErrorReported(c)) {
			let body: unknown = null;
			try {
				body = await c.res.clone().json();
			} catch {
				// response wasn't JSON; ignore
			}
			if (await isUnreportedServerStatus(c)) return;
			// Named by the matched route template: issues group by message, so
			// the raw path (a record id per crawled page) split one failing
			// route into an issue per URL. The path stays a structured field.
			const message =
				(body &&
				typeof body === "object" &&
				"error" in body &&
				typeof (body as { error?: unknown }).error === "string"
					? (body as { error: string }).error
					: null) ?? `HTTP ${c.res.status} from ${c.req.method} ${routePath(c)}`;
			logger.error({ source: "http_response", http_method: c.req.method,
				res_status: c.res.status, path: c.req.path }, message);

			markErrorReported(c);
		}
	});

	// 6. A 5xx the caller disconnected before receiving is its 499. Inside the
	// three middleware above so the span, access log and 5xx capture see it.
	wrapper.use("*", async (c, next) => {
		await next();
		recordCallerAbortAs499(c);
	});

	// 7. Once shutdown closed the database pools, nothing a route does can
	// succeed, and most routes catch the failure into their own 500. Refuse the
	// request before it reaches one so the caller sees a retriable 503.
	wrapper.use("*", async (c, next) => {
		if (isDbShutDown()) return dbShutDownResponse(c);
		return next();
	});

	// 8. Catch-all error handler for thrown exceptions that bubble past route
	// catches. Preserves the original stack trace. A route that reached the
	// database after shutdown closed it gets the same 503 as the refusal above.
	wrapper.onError((err, c) => {
		if (err instanceof DbClosedError) return dbShutDownResponse(c);
		// A route's own response, thrown with the failure behind it
		// (`routeFailure`). Send it unchanged: the route logged its failure, and
		// the span middleware records the cause unless the 5xx is unreportable.
		if (err instanceof HTTPException) {
			if (err.status >= 500) routeFailureCauses.set(c.req.raw, err.cause ?? err);
			return err.getResponse();
		}
		// The HTTP span is still active here; give it the thrown error before
		// the 500 response replaces it.
		recordError(getCurrentSpan(), err, { scope: httpSpanName(c) });
		requestsWithRecordedError.add(c.req.raw);
		if (!isErrorReported(c)) {
			logger.error({ err, source: "app_onError", http_method: c.req.method,
				res_status: 500, path: c.req.path }, "Unhandled error in HTTP handler");
			markErrorReported(c);
		}
		return c.json({ error: "Internal server error" }, 500);
	});

	// Route mounts. `/lobu` is the public Agent API + bundled docs; without
	// it `/lobu/api/v1/agents/*` returns 404 (this was the gap behind #940).
	if (lobuApp) {
		wrapper.route("/lobu", lobuApp);
	}
	wrapper.route("/", mountedMainApp);

	return wrapper;
}

/**
 * Optional SIGUSR2 → V8 heap snapshot wiring. Off by default because
 * snapshots contain in-memory secrets (DB URL, OAuth tokens, secret-proxy
 * cache). Operator opts in by setting `ALLOW_HEAP_SNAPSHOT=1`.
 *
 * Blocks the event loop for ~seconds (proportional to heap size) and
 * requires ~heap-size extra memory while writing. Single-flight + fixed
 * filename (`/tmp/lobu.heapsnapshot`) so a stuck-on flag can't fill tmpfs.
 */
function maybeWireHeapSnapshot(): void {
	if (process.env.ALLOW_HEAP_SNAPSHOT !== "1") return;
	const SNAPSHOT_PATH = "/tmp/lobu.heapsnapshot";
	let inProgress = false;
	process.on("SIGUSR2", () => {
		if (inProgress) {
			logger.warn("[heap] SIGUSR2 ignored — snapshot already in progress");
			return;
		}
		inProgress = true;
		logger.warn(
			{ path: SNAPSHOT_PATH },
			"[heap] SIGUSR2 received — writing heap snapshot (blocks event loop)",
		);
		try {
			v8.writeHeapSnapshot(SNAPSHOT_PATH);
			logger.warn({ path: SNAPSHOT_PATH }, "[heap] snapshot written");
		} catch (err) {
			logger.error({ err }, "[heap] writeHeapSnapshot failed");
		} finally {
			inProgress = false;
		}
	});
	logger.warn(
		"[heap] ALLOW_HEAP_SNAPSHOT=1 — SIGUSR2 will write heap dumps to " +
			SNAPSHOT_PATH +
			". Unset and roll the pod when done; snapshots contain secrets.",
	);
}

/**
 * Build the shared lifecycle. Returns a `start()` that boots the full stack
 * per the canonical ordering. Both entries call this with mode-specific
 * hooks; everything else is identical by construction.
 */
export function createServerLifecycle(
	config: ServerLifecycleConfig,
): ServerLifecycleHandles {
	const {
		mode,
		env,
		host,
		port,
		databaseReadiness,
		preListenHooks = [],
		postListenHooks = [],
		extraTeardown = [],
	} = config;

	const start = async (): Promise<void> => {
		// 1. Database readiness — external PG asserts schema; embedded runs migrations.
		await databaseReadiness();

		// 2. Workspace provider — required before gateway boot.
		await initWorkspaceProvider();

		// Validate the same auth context requests use before starting background
		// workers or accepting traffic. Better Auth initializes lazily; creating
		// the instance alone leaves invalid secrets hidden behind green readiness.
		// Keep request-derived origins out of the cache until a request arrives.
		await (await createAuth(env, undefined, { cache: false })).$context;

		// 3. Embedded Lobu gateway. Owns the public Agent API mounted at `/lobu`
		// by `buildWrapperApp`.
		const lobuApp = await initLobuGateway({
			isReadOnlyLobuTool: isAuthorizationReadOnlyToolName,
		});

		// 4. Task scheduler. Every periodic platform-internal job — token
		// refresh, MCP DB cleanup, automation — runs as a row in
		// `public.runs` with cron-driven self-rescheduling.
		const taskScheduler = await bootTaskScheduler(getLobuCoreServices(), env);

		// 4b. Verified `record` webhook deliveries, committed before their ack,
		// are normalized and stored by whichever replica claims them.
		await startConnectorRecordWorker(getLobuCoreServices().getQueue());

		// 5. 30s connector-run heartbeat-lost reaper. Cross-pod coordinated
		// via advisory lock. This is the single reaper cadence — the
		// `check-stalled-executions` cron no longer calls reapStaleRuns().
		const stopReaper = startStaleRunReaper();

		// 6. Wrapper app + HTTP server. An idle connection must outlive the
		// proxy's own idle limit (90s by default in Traefik, 60s in most load
		// balancers): a proxy that reuses a connection this server is just
		// closing gets a reset, and answers a POST it cannot retry with a 502.
		const wrapper = buildWrapperApp(env, lobuApp);
		const requestListener = getRequestListener(wrapper.fetch);
		let activeHandlers = 0;
		let checkHandlersDrained: (() => void) | undefined;
		const honoListener = async (req: http.IncomingMessage, res: http.ServerResponse) => {
			activeHandlers++;
			// A response that began before shutdown (an event stream) carries no
			// `Connection: close`, so once it ends its kept-alive socket would
			// still hold the closed listener open. End that socket here.
			res.once("finish", () => {
				if (!httpServer.listening) req.socket.destroySoon();
			});
			try {
				await requestListener(req, res);
			} finally {
				activeHandlers--;
				checkHandlersDrained?.();
			}
		};
		const httpServer = http.createServer();
		httpServer.keepAliveTimeout = 100_000;
		httpServer.headersTimeout = 101_000;

		// 7. Vite dev middleware in development; otherwise wire Hono directly.
		const vite = await mountViteDev(httpServer, honoListener);
		if (!vite) {
			httpServer.on("request", honoListener);
		}

		// 8. Pre-listen hooks (install-operator; embedded always, external with
		// LOBU_RUN_OWNS_DB=1).
		for (const hook of preListenHooks) {
			await hook();
		}

		// 9. Shutdown wiring — declared once, called from both SIGTERM and SIGINT.
		// Embedded worker handle is captured in the listen callback below.
		let embeddedWorker: ReturnType<typeof startEmbeddedConnectorWorker> = null;

		const shutdown = async (signal: string): Promise<void> => {
			logger.info(
				{ signal, mode },
				"Received shutdown signal, stopping gracefully...",
			);
			// Flip the readiness flag FIRST so `/health/ready` starts returning
			// 503 immediately. On k8s this lets kube-proxy drop the pod from the
			// Service endpoint set before we tear anything down. The optional
			// drain delay (SHUTDOWN_READINESS_DRAIN_MS, default 0 so local/dev
			// shutdown stays instant) holds teardown for one probe period so the
			// endpoint is actually removed before in-flight connections are cut.
			// Prod sets this (and a matching chart preStop / grace period).
			// SIGINT is interactive (no LB endpoint to drain) — skip the pause.
			markShuttingDown();
			const drainMs = Number(env.SHUTDOWN_READINESS_DRAIN_MS ?? 0);
			if (signal !== "SIGINT" && Number.isFinite(drainMs) && drainMs > 0) {
				await new Promise<void>((resolve) => setTimeout(resolve, drainMs));
			}
			// Each step is wrapped in try/catch so one failing teardown can't
			// block the rest — we still want the listener closed and the
			// process gone, even if (say) the gateway drain rejects. Catch +
			// log + continue.
			const safe = async (step: string, fn: () => Promise<void> | void) => {
				try {
					await fn();
				} catch (err) {
					logger.error({ err, step, mode }, "Shutdown step failed; continuing");
				}
			};
			// Order matters:
			//   a. Stop the embedded connector worker from polling and give its active
			//      job up to 15s to finish while the local HTTP API it uses for progress
			//      and completion reports is still reachable.
			if (embeddedWorker) {
				const worker = embeddedWorker;
				await safe("embeddedWorker.stop", async () => {
					worker.stop();
					await worker.wait(15_000);
				});
			}
			//   b. Stop accepting new HTTP work after the readiness drain above has
			//      let the LB drop this pod's endpoint.
			//      `close()` refuses new connections while letting in-flight
			//      requests finish. Await it before gateway and database teardown so
			//      accepted requests retain those dependencies while draining.
			//      Busy kept-alive connections end after their current response,
			//      which the wrapper marks `Connection: close` during shutdown.
			//      Closing a pipelined socket does not cancel other accepted
			//      handlers on it, so await those even after `close()` completes.
			//      `close()` never completes while an event stream is open, so end
			//      those as soon as the listener refuses connections: their clients
			//      reconnect to a serving replica, and the wait below is spent only
			//      on real requests. It is bounded by HTTP_CLOSE_TIMEOUT_MS (default
			//      10s). Requests still active after that budget may be interrupted
			//      by the remaining teardown. SIGINT
			//      is the interactive path (Ctrl-C in dev, Mac app quit), capped at
			//      1s so local shutdown stays snappy.
			await safe("httpServer.close", async () => {
				const configuredMs = Number(env.HTTP_CLOSE_TIMEOUT_MS ?? 10_000);
				const closeTimeoutMs =
					signal === "SIGINT" ? Math.min(configuredMs, 1_000) : configuredMs;
				await new Promise<void>((resolve) => {
					let settled = false;
					let listenerClosed = false;
					const done = () => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						checkHandlersDrained = undefined;
						resolve();
					};
					const timer = setTimeout(done, closeTimeoutMs);
					timer.unref?.();
					checkHandlersDrained = () => {
						if (listenerClosed && activeHandlers === 0) done();
					};
					httpServer.close(() => {
						listenerClosed = true;
						checkHandlersDrained?.();
					});
					httpServer.closeIdleConnections();
					endEventStreams();
				});
			});
			//   c. Close Vite after the listener stops accepting new connections so
			//      dev-mode HMR sockets detach cleanly.
			await safe("vite.close", async () => {
				await vite?.close();
			});
			//   d. Stop the reaper poll loop.
			await safe("stopReaper", () => stopReaper());
			//   e. Stop the task scheduler dispatch loop.
			await safe("taskScheduler.stop", () => taskScheduler.stop());
			//   f. Drain MCP sessions / DB listeners / secret-proxy. Gateway
			//      holds postgres.js connections that must be released before
			//      mode-specific db teardown runs.
			await safe("stopLobuGateway", () => stopLobuGateway());
			//   g. Close the postgres.js pools for good: a straggler that still
			//      calls getDb() gets DbClosedError (served as a 503 above), not a
			//      freshly dialed pool.
			await safe("shutdownDb", () => shutdownDb());
			//   h. Mode-specific teardown (embedded kills embeddings child, stops
			//      socket server, closes the in-process db).
			for (let i = 0; i < extraTeardown.length; i++) {
				await safe(`extraTeardown[${i}]`, extraTeardown[i]);
			}
			// Telemetry may still be waiting on an unavailable collector. Give it
			// a bounded flush after application teardown, then let the process exit.
			await safe("shutdownTracing", () => shutdownTracing(5_000));
			process.exit(0);
		};
		// Single-flight guard: SIGTERM+SIGINT or a double-tap on either must
		// not run shutdown concurrently — concurrent gateway-stop calls race
		// the secret-proxy close, and concurrent process.exit calls leak.
		let shutdownStarted = false;
		const onSignal = (signal: string) => {
			if (shutdownStarted) {
				logger.warn(
					{ signal, mode },
					"Shutdown already in progress; ignoring signal",
				);
				return;
			}
			shutdownStarted = true;
			void shutdown(signal);
		};
		process.on("SIGTERM", () => onSignal("SIGTERM"));
		process.on("SIGINT", () => onSignal("SIGINT"));

		// 10. Optional heap-snapshot wiring (gated on ALLOW_HEAP_SNAPSHOT=1).
		maybeWireHeapSnapshot();

		// 11. Listen. Post-listen hooks fire inside the callback so any
		// `require.resolve` walks they do (connector dep check) don't add to
		// cold-boot/readiness latency. The embedded connector daemon waits for
		// the listener because its boot-time health check hits `/api/health`.
		logger.info({ host, port, mode }, "Starting server");
		await new Promise<void>((resolve) => {
			httpServer.listen(port, host, () => {
				logger.info(
					{ host, port, mode },
					`Lobu running at http://${host}:${port}`,
				);
				for (const hook of postListenHooks) {
					hook();
				}
				const daemonHost = host === "0.0.0.0" ? "127.0.0.1" : host;
				embeddedWorker = startEmbeddedConnectorWorker(
					env,
					`http://${daemonHost}:${port}`,
				);
				resolve();
			});
		});
	};

	return { start };
}
