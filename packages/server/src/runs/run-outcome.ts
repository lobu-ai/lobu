/**
 * Outcome taxonomy for terminal runs (evals PR 1, lobu#2564).
 *
 * `runs.status` says HOW a run ended; `runs.outcome` says whose fault it was —
 * which is the question every quality read actually asks. The July-2026 z.ai
 * quota storm was misread as a prompt regression because provider 429s and
 * genuine agent protocol violations shared the `failed` bucket.
 *
 * This is THE classifier, and its stamping scope is deliberate:
 *  - every Automation-run terminal-status writer stamps
 *    `outcome = classifyRunOutcome(...)` in the same UPDATE;
 *  - every `status = 'timeout'` writer and every poll.ts dispatch-failure
 *    writer stamps regardless of run_type — those classifications are
 *    message-independent (a timeout or a run the agent never received is
 *    infra for any run type);
 *  - connector/internal-queue/builder completed+failed writers do NOT stamp:
 *    agent_error/scoreable are agent-run concepts, and the message patterns
 *    below are tuned on Automation-run failures. Eval reads filter
 *    `run_type = 'automation'`.
 *
 * Classification prefers structure over string-matching:
 *  1. `completed` → scoreable; `timeout` → infra_error (every timeout class —
 *     unclaimed, heartbeat-stale, coarse TTL, SIGKILL time budget — is a
 *     platform condition, not agent evidence). A coordination-cancelled run
 *     superseded by the Automation's arrival mark is infra for the same reason.
 *  2. A known `AgentErrorCode` → infra_error. The catalog (core/errors.ts) is
 *     exclusively provider/worker/config failures today; an agent-fault code
 *     added there must be mapped here explicitly. A `ToolErrorCode` (a script
 *     Automation's typed sandbox failure) goes by its `classifyErrorKind` kind:
 *     a rejection of what the Automation sent is agent_error, a dependency
 *     failure infra_error. Its message is never consulted.
 *  3. Message patterns, ordered agent-protocol → provider catalog → platform
 *     infra → agent-process, with unknown failures defaulting to agent_error:
 *     fail toward VISIBILITY. An unrecognized failure shows up in the
 *     quality-relevant bucket and gets a pattern added, rather than being
 *     silently excused as infra. Provider wording is recognized by deriving a
 *     code from `classifyErrorMessage` — a new provider failure mode is taught
 *     to the catalog once and every layer learns it, instead of to this file
 *     and the catalog separately, which is how the two drifted.
 */

import {
	AGENT_ERRORS,
	AgentErrorCode,
	classifyErrorKind,
	classifyErrorMessage,
	type ToolErrorCode,
	toToolErrorCode,
} from "@lobu/core";

export type RunOutcome = "infra_error" | "agent_error" | "scoreable";

const KNOWN_AGENT_ERROR_CODES: ReadonlySet<string> = new Set(
	Object.values(AgentErrorCode),
);

/**
 * The agent ran its turn and violated the Automation protocol. Matches the
 * cloud finalize miss (run-completion.ts describeFinalizeMiss) and the device
 * variant (run-lifecycle.ts completeAutomationRun) — both phrase the miss as
 * "without calling".
 */
const AGENT_PROTOCOL_PATTERNS: readonly RegExp[] = [
	/without calling (?:run_sdk|completeWindow|complete_window)/i,
];

/**
 * Platform/config faults, plus provider phrasings LOOSER than the catalog's.
 * Consulted only after `classifyErrorMessage` returned no code, so nothing
 * here may duplicate a catalog pattern — such an entry is unreachable.
 * Sources (14-day corpus, 2026-08-06): the provider-error formatter shape
 * (`url-builder.ts` labelProviderErrorBody), bare quota/limit/billing/401
 * words the catalog keeps narrower on purpose, synthesized worker texts from
 * the AGENT_ERRORS catalog, gateway session/enqueue failures, executor config,
 * and approval walls (a headless run blocked on a human approval is an
 * environment condition, not agent evidence).
 */
const INFRA_PATTERNS: readonly RegExp[] = [
	/returned an error:/i,
	/quota/i,
	/limit reached/i,
	/insufficient balance/i,
	/billing/i,
	/\b401\b/,
	/unauthorized/i,
	/authentication required/i,
	/timed? ?out/i,
	/didn't finish responding/i,
	/couldn't start/i,
	/stopped unexpectedly/i,
	/provider rejected its own tool call/i,
	/no model is configured/i,
	/remained pending/i,
	/blocked on tool approval/i,
	/no local agent executor/i,
	/worker sandbox/i,
	/failed to (?:create|resume|enqueue)/i,
];

/**
 * Run types whose failures are agent turns. The `classifyErrorMessage` catalog
 * is an agent/provider vocabulary, so a connector sync's "Execution timed out
 * after …ms" must not read back as "The agent didn't finish responding".
 */
const AGENT_RUN_TYPES: ReadonlySet<string> = new Set([
	"automation",
	"agent_turn",
	"chat_message",
]);

/**
 * A coded hosted failure is persisted as its catalog text (the API renderer
 * stores `AGENT_ERRORS[code].message`), which the wording classifier does not
 * place. Equality with the catalog entry recovers the code it was written from.
 */
const CODE_BY_CATALOG_MESSAGE: ReadonlyMap<string, AgentErrorCode> = new Map(
	(Object.keys(AGENT_ERRORS) as AgentErrorCode[]).flatMap((code) => {
		const message = AGENT_ERRORS[code].message;
		return message ? [[message, code] as const] : [];
	}),
);

/**
 * The `AgentErrorCode` a run surface renders for a stored failure, derived at
 * read time from `error_message`: the catalog text a coded failure was stored
 * as, else the raw provider wording placed by THE catalog. Null for non-agent
 * run types, empty messages, and anything the catalog cannot place.
 */
export function runErrorCode(
	runType: unknown,
	errorMessage: unknown,
): AgentErrorCode | null {
	if (isReleasedRunError(errorMessage)) return null;
	if (typeof runType !== "string" || !AGENT_RUN_TYPES.has(runType)) return null;
	if (typeof errorMessage !== "string" || !errorMessage) return null;
	return (
		CODE_BY_CATALOG_MESSAGE.get(errorMessage) ??
		classifyErrorMessage(errorMessage) ??
		null
	);
}

/**
 * The failure code a run surface returns for a stored run. An agent run's is
 * its `AgentErrorCode`, derived from the message by {@link runErrorCode}. Any
 * other run returns the `ToolErrorCode` its terminal write stored in
 * `run_metadata.error_code` (an admission refusal, a device's report, an inline
 * failure's structure), and null when it stored none: a connector run's message
 * is never classified here, because the agent catalog misreads it.
 */
export function runFailureCode(
	runType: unknown,
	errorMessage: unknown,
	storedCode: unknown,
): AgentErrorCode | ToolErrorCode | null {
	if (typeof runType === "string" && AGENT_RUN_TYPES.has(runType))
		return runErrorCode(runType, errorMessage);
	return toToolErrorCode(storedCode) ?? null;
}

/**
 * The `error_message` a run carries when `claim_next_window` cancels it because
 * the Automation's arrival mark moved past the range it was queued for.
 *
 * Exported because three places have to agree on it: the producer in
 * `claim-next-window.ts`, the `cancelled` branch below, and the test that pins
 * the mapping. They each held their own copy of the string until the arrival
 * cutover changed it, at which point the classifier silently started returning
 * `null` for every superseded run — neither infra nor agent evidence, just
 * absent from the taxonomy. One constant, compared by equality, removes the
 * class rather than the instance.
 */
export const SUPERSEDED_BY_ARRIVAL_MARK = "Superseded by the Automation arrival mark";

/**
 * Opens the `error_message` of a run its external client gave back with
 * `release_window`. The rest is the client's own explanation, so it is shown as
 * written: a reason that mentions a rate limit is not this platform's provider
 * failure and must not be replaced by that failure's catalog text.
 */
export const RELEASED_RUN_ERROR_PREFIX = "Released by the external client: ";

function isReleasedRunError(message: unknown): boolean {
	return typeof message === "string" && message.startsWith(RELEASED_RUN_ERROR_PREFIX);
}

/**
 * Classify a terminal run. Returns null for non-terminal statuses and for
 * `cancelled` (a human choice — neither infra nor agent evidence).
 */
export function classifyRunOutcome(input: {
	status: string;
	/** A source/admission failure happened before any agent execution. */
	executionStarted?: boolean;
	errorCode?: string | null;
	errorMessage?: string | null;
}): RunOutcome | null {
	switch (input.status) {
		case "completed":
			return "scoreable";
		case "timeout":
			return "infra_error";
		case "cancelled":
			return input.errorMessage === SUPERSEDED_BY_ARRIVAL_MARK
				? "infra_error"
				: null;
		case "failed":
			break;
		default:
			return null;
	}
	if (input.executionStarted === false) return "infra_error";
	// Same verdict as the expired lease it replaces: the work was not attempted
	// to the end, so there is no output to score.
	if (isReleasedRunError(input.errorMessage)) return "infra_error";

	if (input.errorCode && KNOWN_AGENT_ERROR_CODES.has(input.errorCode)) {
		return "infra_error";
	}
	const toolErrorCode = toToolErrorCode(input.errorCode);
	if (toolErrorCode) {
		const kind = classifyErrorKind(toolErrorCode, null);
		if (kind === "user") return "agent_error";
		if (kind === "dependency") return "infra_error";
	}

	const message = input.errorMessage ?? "";
	if (AGENT_PROTOCOL_PATTERNS.some((p) => p.test(message))) {
		return "agent_error";
	}
	// Provider faults are recognized by THE catalog (core/classify-error.ts),
	// not by a second copy of its vocabulary maintained here. Both lists were
	// growing provider wording independently and had already drifted: over the
	// 30 days to 2026-09-15 the catalog knew ChatGPT's "usage limit" and
	// `INFRA_PATTERNS` did not, so 52 prod runs whose provider refused them
	// were recorded as the agent's fault: 47 carrying ChatGPT's subscription
	// "usage limit" (direct, and relayed through codex and opencode crash
	// tails), 4 bare missing-credential failures whose code this path was
	// dropping, and one model-eligibility 403.
	//
	// Ordered AFTER the protocol patterns on purpose. An agent that ended its
	// turn without calling `complete_window` stays agent evidence even when the
	// CLI tail it printed also mentions a rate limit; running the catalog first
	// would let any crash dump quoting a provider excuse itself.
	if (classifyErrorMessage(message)) {
		return "infra_error";
	}
	// The supplement: platform/orchestration faults the catalog has no code
	// for (approval walls, enqueue failures, sweeper timeouts) and provider
	// wording looser than the catalog admits. Not folded into the catalog,
	// which is specifically a PROVIDER/worker-fault vocabulary.
	if (INFRA_PATTERNS.some((p) => p.test(message))) {
		return "infra_error";
	}
	// Unknown failures (incl. agent-process crashes like "claude exited with
	// non-zero status 1") land here: fail toward visibility.
	return "agent_error";
}
