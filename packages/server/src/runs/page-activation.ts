import { browserExtensionSupportsOrigins } from "../connectors/browser-resource";
import type { DbClient } from "../db/client";
import { ToolUserError } from "../utils/errors";
import { meetsClientVersionFloor } from "../worker-api/client-version-floor";

type SqlFragment = ReturnType<DbClient>;

export const DEFAULT_PAGE_ACTIVATION_SECONDS = 86_400;

export function normalizePageActivationUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ToolUserError(`Invalid page activation URL '${value}'.`, 422);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ToolUserError("Page activation URLs must use HTTP or HTTPS.", 422);
	}
	// Preserve query order, repeated values, fragments and trailing slashes: each
	// can identify a different resource. URL handles host case and default ports.
	return url.toString();
}

export function normalizePageActivationUrls(values: string[]): string[] {
	const urls = [...new Set(values.map(normalizePageActivationUrl))];
	if (urls.length === 0 || urls.length > 8) {
		throw new ToolUserError("Page activation requires between 1 and 8 unique URLs.", 422);
	}
	return urls;
}

// Chrome extension 0.6.1 is the first release that verifies the trusted exact
// target URL itself before acting on an activated tab. This is a client
// version floor for one feature, so it reuses the shared floor comparator
// against a floor of its own: the gate tracks the release that added the
// capability, not whatever MIN_CLIENT_VERSION currently enforces.
const EXACT_PAGE_ACTIVATION_FLOOR = new Map([["chrome-extension", "0.6.1"]]);

export function supportsExactPageActivation(version: string | null | undefined): boolean {
	return meetsClientVersionFloor("chrome-extension", version, EXACT_PAGE_ACTIVATION_FLOOR);
}

/** Run metadata: own browsers that opened the draft but use another account. */
export const PAGE_ACTIVATION_REFUSED_BY_KEY = "page_activation_refused_by";

/**
 * Which of its owner's browsers may open a waiting draft: the one its
 * connection is bound to, or any other that is itself connected in the draft's
 * workspace. That browser's account is checked before anything is typed; one
 * that failed the check is not offered the draft again. Poll's hints and the
 * activation endpoint share it, so a hint is never one activation refuses.
 */
export function draftOpenableByBrowserSql(
	sql: DbClient,
	browser: { deviceWorkerId: string | null; appVersion: string | null | undefined },
): SqlFragment {
	return sql`(
		runs.target_device_worker_id IS NULL
		OR runs.target_device_worker_id = ${browser.deviceWorkerId}::uuid
		OR (
			${browserExtensionSupportsOrigins(browser.appVersion)}
			AND EXISTS (
				SELECT 1 FROM connections own_browser
				WHERE own_browser.organization_id = runs.organization_id
				  AND own_browser.connector_key = 'chrome'
				  AND own_browser.device_worker_id = ${browser.deviceWorkerId}::uuid
				  AND own_browser.status = 'active'
				  AND own_browser.deleted_at IS NULL
			)
		)
	)
	AND NOT COALESCE(runs.run_metadata->${PAGE_ACTIVATION_REFUSED_BY_KEY}::text ? ${browser.deviceWorkerId ?? ""}::text, false)`;
}

/** Remember that the browser which opened this draft uses another account. */
export async function refuseDraftInOpeningBrowser(
	sql: DbClient,
	params: { organizationId: string; runId: number },
): Promise<void> {
	await sql`
		UPDATE runs
		SET run_metadata = jsonb_set(
			run_metadata,
			ARRAY[${PAGE_ACTIVATION_REFUSED_BY_KEY}::text],
			COALESCE(run_metadata->${PAGE_ACTIVATION_REFUSED_BY_KEY}::text, '[]'::jsonb)
				|| to_jsonb(activated_by_device_worker_id::text)
		)
		WHERE id = ${params.runId}
		  AND organization_id = ${params.organizationId}
		  AND status = 'running'
		  AND activation_kind = 'page_visit'
		  AND activated_by_device_worker_id IS NOT NULL
	`;
}

/**
 * A draft refused by the browser that opened it waits again for the others.
 * False: this run was not refused, so its failure stands.
 */
export async function returnRefusedDraft(
	sql: DbClient,
	params: { runId: number; workerId: string },
): Promise<boolean> {
	const rows = await sql`
		UPDATE runs
		SET status = 'pending',
		    claimed_by = NULL,
		    claimed_at = NULL,
		    last_heartbeat_at = NULL,
		    executed_by_device_worker_id = NULL,
		    activated_at = NULL,
		    activated_by_device_worker_id = NULL,
		    activation_tab_id = NULL,
		    run_metadata = run_metadata - 'page_activation_url' - 'browser_verified'
		WHERE id = ${params.runId}
		  AND claimed_by = ${params.workerId}
		  AND status = 'running'
		  AND activation_kind = 'page_visit'
		  AND run_metadata->${PAGE_ACTIVATION_REFUSED_BY_KEY}::text ? activated_by_device_worker_id::text
		RETURNING id
	`;
	return rows.length > 0;
}
