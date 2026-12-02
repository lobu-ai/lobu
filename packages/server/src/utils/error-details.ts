const MAX_ERROR_DETAILS_BYTES = 16_384;
const SENSITIVE_TRACE_KEY =
	/(api[_-]?key|apikey|auth[_-]?data|auth[_-]?values|authorization|cookie|credential|password|private[_-]?key|secret|token)/i;

export function redactTraceValue(
	value: unknown,
	depth = 0,
	ancestors = new WeakSet<object>(),
	redactText?: (text: string) => string,
): unknown {
	if (depth > 8) return "[truncated]";
	if (typeof value === "string" && redactText) return redactText(value);
	if (typeof value === "bigint") return value.toString();
	if (!value || typeof value !== "object") return value;
	if (ancestors.has(value)) return "[circular]";
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			return value.map((item) => redactTraceValue(item, depth + 1, ancestors, redactText));
		}
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([key, child]) => [
				key,
				SENSITIVE_TRACE_KEY.test(key)
					? "[redacted]"
					: redactTraceValue(child, depth + 1, ancestors, redactText),
			]),
		);
	} finally {
		ancestors.delete(value);
	}
}

const ISSUE_FINGERPRINT = /^[0-9a-f]{32}$/;

/**
 * The host-generated keys of a failed run, kept when its details are too large
 * to send: the caller still gets the run to inspect, and telemetry still knows
 * the failure was already recorded.
 */
export function failedRunIdentity(value: unknown): {
	run_id?: number;
	failure_fingerprint?: string;
} {
	if (value === null || typeof value !== "object") return {};
	const { run_id: runId, failure_fingerprint: fingerprint } = value as Record<
		string,
		unknown
	>;
	return {
		...(typeof runId === "number" && Number.isSafeInteger(runId)
			? { run_id: runId }
			: {}),
		...(typeof fingerprint === "string" && ISSUE_FINGERPRINT.test(fingerprint)
			? { failure_fingerprint: fingerprint }
			: {}),
	};
}

export function safeErrorDetails(value: unknown, redactText?: (text: string) => string): unknown {
	try {
		const redacted = redactTraceValue(value, 0, undefined, redactText);
		const json = JSON.stringify(redacted);
		if (typeof json !== "string") {
			return {
				truncated: true,
				message: "Structured SDK error details were not JSON-serializable.",
			};
		}
		if (Buffer.byteLength(json, "utf8") <= MAX_ERROR_DETAILS_BYTES) {
			return redacted;
		}
		return {
			truncated: true,
			bytes: Buffer.byteLength(json, "utf8"),
			message: "Structured SDK error details exceeded the transport limit.",
			...failedRunIdentity(redacted),
		};
	} catch {
		return {
			truncated: true,
			message: "Structured SDK error details could not be serialized safely.",
		};
	}
}
