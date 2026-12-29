/**
 * What an operation acts on: in words for the person deciding a held one, and
 * as facts for the policy rules that decide it.
 *
 * Some operations name their target only by an internal reference. The
 * connector answers through its registered {@link ReviewTargetSource}; this
 * module only collects the sources and never names a connector.
 */
import { chromeReviewTargetSource } from "../connectors/chrome-review-target";
import type { DbClient } from "../db/client";

export interface ReviewTargetCall {
	organizationId: string;
	connectionId: number;
	/** The input the operation declares: a field it doesn't declare names nothing it acts on. */
	inputSchema: Record<string, unknown> | undefined;
	input: Record<string, unknown>;
}

/** Who made a call, as its run stores them. */
export interface ReviewTargetRequester {
	principalKind: string | null;
	principalId: string | null;
	userId: string | null;
}

/** What a call acts on. A fact Lobu doesn't know is null. */
export interface CallTarget {
	label: string | null;
	role: string | null;
	url: string | null;
}

/** Both methods read stored data only: callers may hold a row lock. */
export interface ReviewTargetSource {
	connectorKey: string;
	/** Input fields that hold code to run, which a reviewer reads last. */
	codeInputs?: readonly string[];
	/**
	 * One plain-text line, or null when the target is unknown. The requester can
	 * read it too, so it says nothing they have not already been shown.
	 */
	reviewTarget(sql: DbClient, call: ReviewTargetCall, requester: ReviewTargetRequester): Promise<string | null>;
	/** The facts, or null when the call names no target. */
	callTarget(sql: DbClient, call: ReviewTargetCall): Promise<CallTarget | null>;
}

// Read at call time, so importing this module never depends on a source's module having finished loading.
function sources(): ReviewTargetSource[] {
	return [chromeReviewTargetSource];
}

const sourceFor = (connectorKey: string) => sources().find((candidate) => candidate.connectorKey === connectorKey);

export async function describeReviewTarget(
	sql: DbClient,
	connectorKey: string,
	call: ReviewTargetCall,
	requester: ReviewTargetRequester,
): Promise<string | null> {
	return (await sourceFor(connectorKey)?.reviewTarget(sql, call, requester)) ?? null;
}

/** An operation's input schema for the review form, with its code fields marked as code. */
export function reviewInputSchema(
	connectorKey: string,
	schema: ReviewTargetCall["inputSchema"],
): ReviewTargetCall["inputSchema"] {
	const properties = schema?.properties as Record<string, object> | undefined;
	const code = (sourceFor(connectorKey)?.codeInputs ?? []).filter((key) => properties && Object.hasOwn(properties, key));
	if (!properties || code.length === 0) return schema;
	return {
		...schema,
		properties: { ...properties, ...Object.fromEntries(code.map((key) => [key, { ...properties[key], contentMediaType: "text/javascript" }])) },
	};
}

export async function resolveCallTarget(
	sql: DbClient,
	connectorKey: string,
	call: ReviewTargetCall,
): Promise<CallTarget | null> {
	return (await sourceFor(connectorKey)?.callTarget(sql, call)) ?? null;
}
