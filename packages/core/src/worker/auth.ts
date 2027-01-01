import { randomUUID } from "node:crypto";
import { createLogger } from "../logger";
import { decrypt, encrypt } from "../utils/encryption";

const logger = createLogger("worker-auth");

/**
 * Fast envelope check for the AES-GCM worker-token wire format.
 *
 * This does not authenticate or decrypt the token. Call {@link verifyWorkerToken}
 * before trusting any claim.
 */
export function looksLikeWorkerToken(token: string): boolean {
  return /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/i.test(token);
}

/**
 * Worker authentication using encrypted conversation ID.
 * Token format: encrypted(JSON payload of thread metadata).
 */

/** See {@link WorkerTokenData.chatAccess}. */
export const CHAT_TURN_ACCESS = [
  "member",
  "org_shared",
  "public_visitor",
  "reply_only",
] as const;
export type ChatTurnAccess = (typeof CHAT_TURN_ACCESS)[number];

export interface WorkerTokenData {
  /**
   * Separates worker-facing bearers, credentials exposed to agent subprocesses
   * through HTTP_PROXY, and the server-only embedded MCP credential.
   *
   * Absent means "worker" for tokens minted before this discriminator existed;
   * `gateway-mcp` is never returned to or minted inside an agent process.
   */
  tokenKind?: "worker" | "egress-proxy" | "gateway-mcp";
  userId: string;
  conversationId: string;
  channelId: string;
  teamId?: string;
  agentId?: string;
  /**
   * Owning organization of the agent the token was minted for. Used by the
   * HTTP proxy to scope per-tenant lookups (e.g. per-agent grants)
   * so org A's decisions can never satisfy org B's requests. Optional only
   * because some internal/preflight call sites mint tokens before the owning
   * org has been resolved; production agent runs always set it.
   */
  organizationId?: string;
  connectionId?: string;
  /**
   * Full Chat SDK thread id selected by the gateway when the turn is queued.
   * Signed because worker response bodies are untrusted routing input.
   */
  responseThreadId?: string;
  deploymentName: string;
  timestamp: number;
  platform?: string;
  /**
   * Turn origin (`platformMetadata.source`, e.g. automation-run /
   * scheduled-job / connector-repair / internal). Carried so interaction
   * cards emitted from a headless turn can be stamped headless and exempted
   * from the SSE-owner gate — no browser SSE connection exists on any pod for
   * a headless run, so an owner-gated card would dead-letter. Absent for
   * interactive (browser-driven) runs. `followup` marks a chat follow-up: not
   * headless, and still decided by its chat sender.
   */
  source?: string;
  /**
   * Side-effect mode for this run, derived server-side from `runs.run_type`
   * when the session was authorized. `capture` marks an eval run: mutating
   * work is recorded and NOT performed. Absent means live — see the rollout
   * note in gateway/orchestration/worker-token-claims.ts. Signed, so a worker
   * cannot promote itself to live.
   */
  executionMode?: "live" | "capture";
  /**
   * The parent Automation `runs.id` for this one-shot session. NOT
   * {@link runId} — an Automation execution writes a parent row and a
   * per-turn chat_message row. A capture session records its suppressed side
   * effects onto this row and must carry it. A live session MAY carry it as
   * signed parent identity; today the mint sets it only for capture, so no
   * live consumer reads it yet.
   */
  automationRunId?: number;
  sessionKey?: string;
  traceId?: string;
  /** Unique token ID — enables targeted revocation. */
  jti?: string;
  /**
   * Optional `runs.id` this token is scoped to. Present only on per-job
   * tokens minted by the runs queue dispatcher at thread-message time;
   * the deployment-lifetime WORKER_TOKEN minted at spawn time does NOT
   * carry it. The snapshot route requires equality between this field
   * and the request body's `runId` so a worker bearing a same-(org,
   * agent, conv) token cannot POST under a different run's slot —
   * codex round 2, finding A on PR #865.
   */
  runId?: number;
  /**
   * Per-turn message id this token's work was dispatched for. Set alongside
   * {@link runId} by the runs-queue dispatcher (MessageConsumer.handleMessage),
   * which arms the turn-timeout marker with the SAME `messageId`. The token
   * refresh gate uses it to require a live marker for THIS turn specifically
   * (`deploymentName:messageId`), not merely any live turn on the deployment —
   * otherwise a still-valid token from a completed turn could refresh while a
   * later, unrelated turn on the same deployment is live. Long-lived deployment
   * tokens do NOT carry it.
   */
  messageId?: string;
  /**
   * Per-turn allowlist of internal admin tool NAMES this token may call.
   * Enforced exact-name at the execute gate (`tools/execute.ts`); absent for
   * every normal agent/turn, so a forged or normal token grants no admin
   * access. Nothing mints it today (the builder admin grant is gone); the
   * claim stays in the token contract for compatibility.
   */
  adminTools?: string[];
  /**
   * The Lobu auth user (`member.userId`) this turn acts as on the direct MCP
   * lane, resolved SERVER-SIDE at mint from verified state — for a chat turn,
   * the member the platform sender is linked to in this organization. Chat
   * turns keep the platform principal in `userId`, so direct MCP auth must
   * never reinterpret a Slack/Telegram id as a `member.userId`; it reads this
   * claim instead and re-checks the membership on every request. Required
   * whenever {@link adminTools} is present. On an `org_shared` chat turn (a
   * linked member in a group conversation) it is attribution only: the turn
   * acts with no user. A web turn (`platform: "api"`) acts as the person it
   * names, with their own role.
   */
  actorUserId?: string;
  /**
   * Set (always `true`) only on a web turn whose {@link actorUserId} wrote the
   * message themselves, signed in and in their own conversation. Their
   * personal memory may be read, and the question is kept private to them. A
   * bearer credential or a schedule proves authority, not a human reader.
   */
  personalReader?: true;
  /**
   * The authority a CHAT turn runs with, decided server-side at mint from
   * verified state (`gateway/orchestration/chat-turn-actor.ts` in the server):
   * - `member`: a linked member in a direct message; acts as
   *   {@link actorUserId} with their own role and private connections.
   * - `org_shared`: a linked member in a group conversation, or an unlinked
   *   sender the platform vouches for as same-tenant; no user,
   *   ordinary-member role, org-shared connections only.
   * - `public_visitor`: an unvouched sender of a public organization; the
   *   anonymous public-read path.
   * - `reply_only`: an unvouched sender of a private organization; no
   *   workspace tools at all.
   * Absent on a chat turn means reply-only (fail closed). Ignored on headless
   * turns, which have no chat sender.
   */
  chatAccess?: ChatTurnAccess;
  /**
   * The chat turn's workspace grant beyond its own `organizationId`: set
   * (always `true`) only on a `member` turn in a direct message. The token's
   * organization stays the default for every call; a call that names another
   * workspace acts there as {@link actorUserId} when that user is a member of
   * it at request time (membership is read then, never embedded here).
   * Absent means the turn reaches its own organization only.
   */
  chatSenderWorkspaces?: true;
  /**
   * Selected runtime-provider id (e.g. "vercel"), resolved from the agent's
   * environment at token-mint time. The generic `/internal/runtime/exec` route
   * trusts THIS signed claim to pick the gateway-side provider — the worker
   * never names a provider over the wire, so a compromised worker cannot reach
   * a provider/credential its org didn't configure. Absent → the worker runs
   * its in-process just-bash backend (no remote runtime).
   */
  runtimeProviderId?: string;
  /**
   * The `sandboxes.id` whose vault credential backs {@link runtimeProviderId}
   * (rows `sandbox:<id>:<field>`). Absent → gateway resolves the provider
   * credential from system env only. Set together with `runtimeProviderId`.
   */
  sandboxId?: string;
  /**
   * Egress allowlist (the agent's resolved `networkConfig.allowedDomains`) for a
   * remote runtime sandbox. Carried as a SIGNED claim — set gateway-side at mint
   * from the agent's network config — because the generic `/internal/runtime/exec`
   * route must NOT trust a worker-supplied list: the worker is the sandbox-ee, so
   * a compromised one could send `["*"]` and get an allow-all sandbox, bypassing
   * egress policy. Absent/empty → the sandbox is `deny-all` (fail closed).
   */
  allowedDomains?: string[];
  /**
   * Egress denylist (the agent's `networkConfig.deniedDomains`) for a remote
   * runtime sandbox — signed for the same reason as {@link allowedDomains}.
   * Providers that cannot express exclusions must fail closed: drop any allow
   * entry the denylist covers rather than granting it.
   */
  deniedDomains?: string[];
  /**
   * Nix packages to provision inside a remote runtime sandbox (the agent's
   * resolved `nixConfig.packages` unioned with its connections' contributed
   * tooling). Signed for the same reason as {@link allowedDomains}: the worker
   * is the sandbox-ee, so a compromised one must not be able to name its own
   * package set — every entry here reaches a `nix profile install` command line.
   * The local (embedded) path wraps the worker spawn in `nix-shell` instead and
   * ignores this claim. Absent/empty → nothing is provisioned and a contributed
   * CLI is simply absent from PATH (honest degradation, never a silent success).
   */
  nixPackages?: string[];
}

export interface WorkerTokenOptions {
  channelId: string;
  teamId?: string;
  agentId?: string;
  organizationId?: string;
  connectionId?: string;
  /** Full trusted Chat SDK thread id. See WorkerTokenData.responseThreadId. */
  responseThreadId?: string;
  platform?: string;
  /** Headless run origin — see WorkerTokenData.source. */
  source?: string;
  /** Side-effect mode — see WorkerTokenData.executionMode. */
  executionMode?: "live" | "capture";
  /** Parent Automation run for this session — see WorkerTokenData.automationRunId. */
  automationRunId?: number;
  sessionKey?: string;
  traceId?: string;
  /**
   * Bind the token to a single `runs.id`. Set only by the runs-queue
   * dispatcher's per-job token mint (MessageConsumer.handleMessage on
   * the gateway side). Long-lived deployment tokens must NOT pass this
   * — they'd be wrong for subsequent runs. See WorkerTokenData.runId
   * for the consumption contract.
   */
  runId?: number;
  /**
   * Per-turn message id, set alongside `runId` by the runs-queue dispatcher.
   * Binds token refresh to this turn's own liveness marker. See
   * WorkerTokenData.messageId.
   */
  messageId?: string;
  /**
   * Admin-tool allowlist for this turn. See WorkerTokenData.adminTools.
   */
  adminTools?: string[];
  /** Lobu auth user the turn acts as. See WorkerTokenData.actorUserId. */
  actorUserId?: string;
  /** The actor reads the reply themselves. See WorkerTokenData.personalReader. */
  personalReader?: true;
  /** Chat turn authority. See WorkerTokenData.chatAccess. */
  chatAccess?: ChatTurnAccess;
  /** Sender-workspace grant. See WorkerTokenData.chatSenderWorkspaces. */
  chatSenderWorkspaces?: true;
  /** Selected runtime provider id. See WorkerTokenData.runtimeProviderId. */
  runtimeProviderId?: string;
  /** Selected sandbox id backing the runtime credential. See WorkerTokenData.sandboxId. */
  sandboxId?: string;
  /** Resolved egress allowlist for a remote runtime sandbox. See WorkerTokenData.allowedDomains. */
  allowedDomains?: string[];
  /** Resolved egress denylist for a remote runtime sandbox. See WorkerTokenData.deniedDomains. */
  deniedDomains?: string[];
  /** Resolved nix package set for a remote runtime sandbox. See WorkerTokenData.nixPackages. */
  nixPackages?: string[];
}

function generateToken(
  userId: string,
  conversationId: string,
  deploymentName: string,
  options: WorkerTokenOptions,
  tokenKind: "worker" | "egress-proxy",
  jti = randomUUID(),
  timestamp = Date.now()
): string {
  if (!options.channelId) {
    throw new Error("channelId is required for worker token generation");
  }

  const payload: WorkerTokenData = {
    tokenKind,
    userId,
    conversationId,
    channelId: options.channelId,
    teamId: options.teamId,
    agentId: options.agentId,
    organizationId: options.organizationId,
    connectionId: options.connectionId,
    responseThreadId: options.responseThreadId,
    deploymentName,
    timestamp,
    platform: options.platform,
    source: options.source,
    executionMode: options.executionMode,
    automationRunId: options.automationRunId,
    sessionKey: options.sessionKey,
    traceId: options.traceId,
    jti,
    runId: options.runId,
    messageId: options.messageId,
    adminTools: options.adminTools,
    actorUserId: options.actorUserId,
    personalReader: options.personalReader,
    chatAccess: options.chatAccess,
    chatSenderWorkspaces: options.chatSenderWorkspaces,
    runtimeProviderId: options.runtimeProviderId,
    sandboxId: options.sandboxId,
    allowedDomains: options.allowedDomains,
    deniedDomains: options.deniedDomains,
    nixPackages: options.nixPackages,
  };

  return encrypt(JSON.stringify(payload));
}

export function generateWorkerToken(
  userId: string,
  conversationId: string,
  deploymentName: string,
  options: WorkerTokenOptions
): string {
  return generateToken(
    userId,
    conversationId,
    deploymentName,
    options,
    "worker"
  );
}

/** Mint a session bearer and advertise the same lifetime the verifier enforces. */
export function generateWorkerTokenWithExpiry(
  userId: string,
  conversationId: string,
  deploymentName: string,
  options: WorkerTokenOptions
): { token: string; expiresAt: number } {
  const issuedAt = Date.now();
  return {
    token: generateToken(
      userId,
      conversationId,
      deploymentName,
      options,
      "worker",
      randomUUID(),
      issuedAt
    ),
    expiresAt: workerTokenExpiresAt(issuedAt),
  };
}

/**
 * Mint deployment-lifetime worker and proxy credentials with one revocation
 * identity. Revoking the deployment token must also stop its egress.
 */
export function generateWorkerTokenPair(
  userId: string,
  conversationId: string,
  deploymentName: string,
  options: WorkerTokenOptions
): { workerToken: string; egressProxyToken: string } {
  const jti = randomUUID();
  return {
    workerToken: generateToken(
      userId,
      conversationId,
      deploymentName,
      options,
      "worker",
      jti
    ),
    egressProxyToken: generateToken(
      userId,
      conversationId,
      deploymentName,
      options,
      "egress-proxy",
      jti
    ),
  };
}

/**
 * Narrow a verified worker credential to the embedded MCP hop.
 *
 * The gateway derives this only for its internal upstream hop. For tool calls,
 * that happens after worker authentication and pre-tool policy. The derived
 * credential preserves the original token's timestamp, revocation id, and
 * identity claims, but worker-facing routes reject its distinct token kind.
 */
export function mintGatewayMcpToken(workerToken: string): string | null {
  const data = verifyWorkerToken(workerToken);
  if (!data) return null;
  return encrypt(
    JSON.stringify({
      ...data,
      tokenKind: "gateway-mcp" satisfies WorkerTokenData["tokenKind"],
    })
  );
}

function parsePositiveIntEnv(
  name: string,
  fallback: number,
  allowZero = false
): number {
  const raw = parseInt(process.env[name] ?? "", 10);
  if (Number.isNaN(raw)) return fallback;
  if (allowZero ? raw < 0 : raw <= 0) return fallback;
  return raw;
}

function workerTokenExpiresAt(issuedAt: number): number {
  return (
    issuedAt + parsePositiveIntEnv("WORKER_TOKEN_TTL_MS", 2 * 60 * 60 * 1000)
  );
}

/**
 * Verify and decrypt a worker authentication token
 */
function verifyToken(
  token: string,
  expectedKind: "worker" | "egress-proxy" | "gateway-mcp"
): WorkerTokenData | null {
  // Routes try a worker token before PAT/OAuth, so most bearers seen here are
  // something else. Only a token in the worker envelope is a failed verify.
  if (!looksLikeWorkerToken(token)) return null;
  try {
    const parsed: unknown = JSON.parse(decrypt(token));

    // Decrypted plaintext is attacker-influenced — `as` would coerce `null`,
    // an array, a string, or a number into `WorkerTokenData` and let
    // downstream consumers TypeError off undefined fields. Validate shape
    // before treating it as a payload.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      logger.error("Worker token rejected: payload is not a plain object");
      return null;
    }
    const data = parsed as WorkerTokenData;

    const tokenKind = data.tokenKind ?? "worker";
    if (
      (tokenKind !== "worker" &&
        tokenKind !== "egress-proxy" &&
        tokenKind !== "gateway-mcp") ||
      tokenKind !== expectedKind
    ) {
      logger.error(`Token rejected: expected ${expectedKind} credential`);
      return null;
    }

    if (
      typeof data.conversationId !== "string" ||
      !data.conversationId ||
      typeof data.userId !== "string" ||
      !data.userId ||
      typeof data.deploymentName !== "string" ||
      !data.deploymentName ||
      typeof data.timestamp !== "number" ||
      !data.timestamp
    ) {
      logger.error(
        "Worker token rejected: missing or wrongly-typed required fields"
      );
      return null;
    }
    // `runId` is optional but must be a positive integer when present.
    // A forged token with `runId: "*"` (or NaN, or negative) would pass
    // the verification check and then defeat the snapshot route's
    // equality check below if downstream code compared loosely.
    if (data.runId !== undefined) {
      if (
        typeof data.runId !== "number" ||
        !Number.isInteger(data.runId) ||
        data.runId <= 0
      ) {
        logger.error("Worker token rejected: runId must be a positive integer");
        return null;
      }
    }
    // Same shape rule for `automationRunId` — it addresses the parent
    // Automation run row, so a non-integer must be rejected here rather than
    // reaching a query as a coerced value.
    if (data.automationRunId !== undefined) {
      if (
        typeof data.automationRunId !== "number" ||
        !Number.isInteger(data.automationRunId) ||
        data.automationRunId <= 0
      ) {
        logger.error(
          "Worker token rejected: automationRunId must be a positive integer"
        );
        return null;
      }
    }
    // `executionMode` decides whether the run may touch the outside world, and
    // every consumer tests it for equality with "capture". An unrecognised
    // value would therefore read as live and let an eval replay perform real
    // side effects, so an unknown mode is rejected rather than defaulted.
    if (
      data.executionMode !== undefined &&
      data.executionMode !== "live" &&
      data.executionMode !== "capture"
    ) {
      logger.error(
        "Worker token rejected: executionMode must be 'live' or 'capture'"
      );
      return null;
    }
    // A capture token must name the row that records suppressed effects. The
    // reverse is deliberately NOT enforced: a live token carrying a parent
    // Automation run id is a valid shape, so the two are checked in one
    // direction only.
    if (
      data.executionMode === "capture" &&
      data.automationRunId === undefined &&
      data.runId === undefined
    ) {
      logger.error(
        "Worker token rejected: executionMode 'capture' requires automationRunId or runId"
      );
      return null;
    }
    // `adminTools` is optional but must be a string[] when present — a forged
    // token with a non-array (or non-string elements) must be rejected, not
    // coerced, before the execute gate trusts it to allow internal tools.
    if (data.adminTools !== undefined) {
      if (
        !Array.isArray(data.adminTools) ||
        data.adminTools.length === 0 ||
        !data.adminTools.every((t) => typeof t === "string")
      ) {
        logger.error(
          "Worker token rejected: adminTools must be a non-empty string[]"
        );
        return null;
      }
    }
    // The allowlist limits WHAT may run; the resolved auth subject says WHO
    // authorized it. An allowlist without its actor would tempt callers to
    // reinterpret the platform-scoped `userId` as an auth user again. The
    // reverse is valid: an ordinary chat turn acts as its sender with no
    // admin allowlist at all.
    if (data.adminTools !== undefined && data.actorUserId === undefined) {
      logger.error("Worker token rejected: adminTools requires actorUserId");
      return null;
    }
    if (
      data.actorUserId !== undefined &&
      (typeof data.actorUserId !== "string" || !data.actorUserId)
    ) {
      logger.error(
        "Worker token rejected: actorUserId must be a non-empty string"
      );
      return null;
    }
    // Opens a person's private memory, so it exists only as the literal `true`
    // on a token that names that person.
    if (
      data.personalReader !== undefined &&
      (data.personalReader !== true || data.actorUserId === undefined)
    ) {
      logger.error(
        "Worker token rejected: personalReader requires actorUserId"
      );
      return null;
    }
    // `chatAccess` decides what a chat sender may reach, so an unknown value
    // is rejected rather than defaulted, and the member tier must name its
    // member: the claim alone never grants a user identity.
    if (
      data.chatAccess !== undefined &&
      !(CHAT_TURN_ACCESS as readonly unknown[]).includes(data.chatAccess)
    ) {
      logger.error("Worker token rejected: unknown chatAccess");
      return null;
    }
    if (data.chatAccess === "member" && data.actorUserId === undefined) {
      logger.error(
        "Worker token rejected: a member chatAccess requires actorUserId"
      );
      return null;
    }
    // The sender-workspace grant widens what a turn reaches, so it exists
    // only as the literal `true` on a member turn that names its member.
    if (
      data.chatSenderWorkspaces !== undefined &&
      (data.chatSenderWorkspaces !== true || data.chatAccess !== "member")
    ) {
      logger.error(
        "Worker token rejected: chatSenderWorkspaces requires a member chatAccess"
      );
      return null;
    }
    // `runtimeProviderId` / `sandboxId` are optional but, when present, the
    // runtime route trusts them to pick a provider + vault credential. A forged
    // token with a non-string here must be rejected, not coerced.
    if (
      data.runtimeProviderId !== undefined &&
      typeof data.runtimeProviderId !== "string"
    ) {
      logger.error("Worker token rejected: runtimeProviderId must be a string");
      return null;
    }
    if (data.sandboxId !== undefined && typeof data.sandboxId !== "string") {
      logger.error("Worker token rejected: sandboxId must be a string");
      return null;
    }
    // `nixPackages` feeds a `nix profile install` command line in the remote
    // runtime provider. Reject a non-string[] here rather than coercing — the
    // provider validates each NAME through `nixPackageAttrRef`, but a non-array
    // (or a nested object) would defeat that per-element check entirely.
    if (data.nixPackages !== undefined) {
      if (
        !Array.isArray(data.nixPackages) ||
        !data.nixPackages.every((p) => typeof p === "string")
      ) {
        logger.error("Worker token rejected: nixPackages must be a string[]");
        return null;
      }
    }

    // Default TTL 2h (was 24h — a leaked token had no revocation path for a
    // full day). Override via WORKER_TOKEN_TTL_MS. Clock-skew tolerance via
    // WORKER_TOKEN_CLOCK_SKEW_MS. Tokens timestamped further in the future
    // than the skew are rejected too — otherwise forward drift would grant
    // an unbounded validity window.
    const skewMs = parsePositiveIntEnv(
      "WORKER_TOKEN_CLOCK_SKEW_MS",
      30 * 1000,
      true
    );
    const age = Date.now() - data.timestamp;
    if (Date.now() > workerTokenExpiresAt(data.timestamp) + skewMs) {
      logger.error("Worker token rejected: expired");
      return null;
    }
    if (-age > skewMs) {
      logger.error("Worker token rejected: timestamp in the future");
      return null;
    }

    return data;
  } catch (error) {
    // Pino expects `(obj, msg)` for Error serialization. The previous
    // `(msg, error)` form fell through to message-only logging and rendered
    // the actual decryption / parse error as `{}`, hiding the real cause.
    logger.error(
      {
        err:
          error instanceof Error
            ? { name: error.name, message: error.message }
            : error,
      },
      "Error verifying token"
    );
    return null;
  }
}

export function verifyWorkerToken(token: string): WorkerTokenData | null {
  return verifyToken(token, "worker");
}

export function verifyEgressProxyToken(token: string): WorkerTokenData | null {
  return verifyToken(token, "egress-proxy");
}

export function verifyGatewayMcpToken(token: string): WorkerTokenData | null {
  return verifyToken(token, "gateway-mcp");
}
