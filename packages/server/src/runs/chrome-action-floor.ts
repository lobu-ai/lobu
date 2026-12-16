import type { DbClient } from "../db/client";
import { meetsClientVersionFloor } from "../worker-api/client-version-floor";

const PLATFORM = "chrome-extension";

// Chrome extension 0.9.21 is the first release that honours these inputs. An
// older one ignores an input it does not know (the chrome manifest's input
// schemas allow extra properties), so get_accessibility_tree would quietly
// return the viewport only, and type_ref would type into the field that
// require_empty was sent to protect. Like the exact page-activation floor,
// each is a client version floor of its own on the shared comparator: the
// gate tracks the release that added the capability, not MIN_CLIENT_VERSION.
const REF_CONTRACT_FLOOR = new Map([[PLATFORM, "0.9.21"]]);

const GATED_INPUTS = [
	{ action: "get_accessibility_tree", input: "include_offscreen", floor: REF_CONTRACT_FLOOR },
	{ action: "type_ref", input: "require_empty", floor: REF_CONTRACT_FLOOR },
] as const;

/**
 * Why a Chrome action must not be released to its pinned extension, or null
 * when that extension serves every input it uses. An input left out, null or
 * false is not gated. A device with no readable version cannot prove it serves
 * a gated input, so it is refused.
 *
 * Every path that releases an action to a device asks with the input it is
 * about to release: a new run, an approval (whose reviewer may have edited the
 * input) and a confirmed check.
 */
export async function chromeActionFloorRefusal(
	sql: DbClient,
	connectorKey: string,
	deviceWorkerId: string | null,
	action: { key: string; input: Record<string, unknown> | null },
): Promise<{ message: string; code: "PRECONDITION_FAILED" } | null> {
	if (connectorKey !== "chrome") return null;
	const gate = GATED_INPUTS.find((candidate) => {
		if (candidate.action !== action.key) return false;
		const value = action.input?.[candidate.input];
		return value != null && value !== false;
	});
	if (!gate) return null;
	const [device] = deviceWorkerId
		? await sql<{ app_version: string | null }>`
			SELECT app_version FROM device_workers WHERE id = ${deviceWorkerId}::uuid
		`
		: [];
	if (meetsClientVersionFloor(PLATFORM, device?.app_version ?? null, gate.floor)) return null;
	return {
		message: `Update the Lobu Chrome extension to version ${gate.floor.get(PLATFORM)} or newer to use ${gate.action} ${gate.input}, then reload it and retry.`,
		code: "PRECONDITION_FAILED",
	};
}
