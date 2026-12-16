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

type GatedInput = (typeof GATED_INPUTS)[number];

/**
 * The version-gated input a Chrome action uses, or null when every extension
 * serves it. An input left out, null or false is not gated.
 */
export function gatedChromeActionInput(
	connectorKey: string,
	actionKey: string,
	input: Record<string, unknown> | null,
): GatedInput | null {
	if (connectorKey !== "chrome") return null;
	return (
		GATED_INPUTS.find((gate) => {
			if (gate.action !== actionKey) return false;
			const value = input?.[gate.input];
			return value != null && value !== false;
		}) ?? null
	);
}

/**
 * Why the pinned extension must be updated before it is sent the action, or
 * null when its version serves the input. A missing or unparseable version
 * cannot prove it does, so it is refused.
 */
export function chromeExtensionUpdateRequired(gate: GatedInput, appVersion: string | null): string | null {
	if (meetsClientVersionFloor(PLATFORM, appVersion, gate.floor)) return null;
	return `Update the Lobu Chrome extension to version ${gate.floor.get(PLATFORM)} or newer to use ${gate.action} ${gate.input}, then reload it and retry.`;
}
