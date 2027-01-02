import { createPrivateKey, sign } from "node:crypto";
import { connect } from "node:http2";
import { z } from "zod";

/** Apple's push service, for alerts on an iPhone. */

const ORIGINS = {
	production: "https://api.push.apple.com",
	sandbox: "https://api.sandbox.push.apple.com",
} as const;
const TIMEOUT_MS = 10_000;
/** Apple refuses a provider token older than an hour, or one renewed too often. */
const TOKEN_LIFETIME_MS = 45 * 60 * 1000;

const ADDRESS = /^apns:(sandbox|production):([A-Za-z0-9][A-Za-z0-9.-]{0,154}):([0-9a-f]{64,200})$/;

/** The apps this server alerts. Apple's key can sign for every app of its team, so an app never names its own. */
function isOwnApp(appId: string): boolean {
	return (process.env.APNS_APP_IDS ?? "ai.lobu.ios").split(",").some((own) => own.trim() === appId);
}

/** `session.pushAddress` as an app may write it; null turns its alerts off. */
export const pushAddressSchema = z
	.string()
	.regex(ADDRESS, "Expected apns:<sandbox|production>:<app id>:<token>.")
	.refine((address) => isOwnApp(ADDRESS.exec(address)?.[2] ?? ""), "This server sends no alerts to that app.")
	.nullable();

export interface PushAlert {
	title: string;
	body: string;
	/** Alerts of one thread stack together on the phone. */
	thread: string;
	/** A later alert with the same id replaces the earlier one, so a retry never shows two. */
	collapseId: string;
	/** Quiet alerts go to the list without a sound or lighting up the screen. */
	quiet: boolean;
	/** When Apple stops trying to reach a phone that is off. */
	expiresAt: Date;
	/** What the app needs to open the right thing and show the site's icon. */
	lobu: Record<string, string | number>;
}

type PushOutcome = "sent" | "gone";
export type SendPush = (address: string, alert: PushAlert) => Promise<PushOutcome>;

interface ApnsKey {
	key: string;
	keyId: string;
	teamId: string;
}

function apnsKey(): ApnsKey | null {
	const { APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID } = process.env;
	if (!APNS_KEY || !APNS_KEY_ID || !APNS_TEAM_ID) return null;
	// A secret store may keep the key's line breaks escaped.
	return { key: APNS_KEY.replaceAll("\\n", "\n"), keyId: APNS_KEY_ID, teamId: APNS_TEAM_ID };
}

export function pushConfigured(): boolean {
	return apnsKey() !== null;
}

// Each replica signs its own; Apple accepts any number of valid tokens at once.
let signed: { token: string; keyId: string; at: number } | null = null;

function providerToken({ key, keyId, teamId }: ApnsKey): string {
	if (signed?.keyId === keyId && Date.now() - signed.at < TOKEN_LIFETIME_MS) return signed.token;
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const head = `${part({ alg: "ES256", kid: keyId })}.${part({ iss: teamId, iat: Math.floor(Date.now() / 1000) })}`;
	const signature = sign("sha256", Buffer.from(head), { key: createPrivateKey(key), dsaEncoding: "ieee-p1363" });
	signed = { token: `${head}.${signature.toString("base64url")}`, keyId, at: Date.now() };
	return signed.token;
}

/** Apple's answers that mean this phone no longer takes alerts from this app. */
const GONE = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "ExpiredToken", "Unregistered"]);

/**
 * Hand one alert to Apple. "gone" means the address is dead and should be
 * forgotten; everything else that is not accepted throws, so the task retries.
 */
export async function sendApns(
	address: string,
	alert: PushAlert,
	origin?: string,
): Promise<PushOutcome> {
	const match = ADDRESS.exec(address);
	if (!match || !isOwnApp(match[2]!)) return "gone";
	const key = apnsKey();
	if (!key) throw new Error("Apple push is not configured");
	const [, environment, topic, token] = match as unknown as [string, keyof typeof ORIGINS, string, string];

	const { status, reason } = await new Promise<{ status: number; reason: string | null }>((resolve, reject) => {
		const client = connect(origin ?? ORIGINS[environment]);
		const fail = (error: Error) => {
			client.destroy();
			reject(error);
		};
		client.on("error", fail);
		client.setTimeout(TIMEOUT_MS, () => fail(new Error("Apple push timed out")));
		const request = client.request({
			":method": "POST",
			":path": `/3/device/${token}`,
			authorization: `bearer ${providerToken(key)}`,
			"apns-topic": topic,
			"apns-push-type": "alert",
			"apns-priority": alert.quiet ? "5" : "10",
			"apns-expiration": String(Math.floor(alert.expiresAt.getTime() / 1000)),
			"apns-collapse-id": alert.collapseId,
		});
		let code = 0;
		let answer = "";
		request.setEncoding("utf8");
		request.on("error", fail);
		request.on("response", (headers) => { code = Number(headers[":status"]); });
		request.on("data", (chunk: string) => { answer += chunk; });
		request.on("end", () => {
			client.close();
			let reason: string | null = null;
			try {
				reason = (JSON.parse(answer) as { reason?: string }).reason ?? null;
			} catch {
				// An accepted alert has no body.
			}
			resolve({ status: code, reason });
		});
		request.end(JSON.stringify({
			aps: {
				alert: { title: alert.title, body: alert.body },
				"thread-id": alert.thread,
				"interruption-level": alert.quiet ? "passive" : "active",
				// Lets the app add the site's icon and the number on its own icon.
				"mutable-content": 1,
				...(alert.quiet ? {} : { sound: "default" }),
			},
			lobu: alert.lobu,
		}));
	});
	if (status === 200) return "sent";
	if (reason && GONE.has(reason)) return "gone";
	if (reason === "ExpiredProviderToken") signed = null;
	throw new Error(`Apple push answered ${status}${reason ? ` ${reason}` : ""}`);
}
