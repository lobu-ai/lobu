/**
 * The signup welcome email points at the same first task Home shows, and when
 * the signup came through an assistant's OAuth consent (ChatGPT, Claude), it
 * links straight into that assistant with the task pre-filled.
 *
 * Drives a real email sign-up through the Better Auth handler and captures the
 * outgoing Cloudflare Email Sending request.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAuthCacheForTests, createAuth } from "../../../auth/index";
import { getEnvFromProcess } from "../../../utils/env";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";

const EMAIL_ENV = {
	CLOUDFLARE_EMAIL_ACCOUNT_ID: "test_account_id",
	CLOUDFLARE_EMAIL_API_TOKEN: "test_token",
	EMAIL_FROM_AUTH: "Lobu <auth@test.example.com>",
};

interface SentEmail {
	to: string;
	html: string;
	text: string;
}

function captureEmails() {
	const sent: SentEmail[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (!url.startsWith("https://api.cloudflare.com/")) return original(input, init);
		sent.push(JSON.parse(String(init?.body)) as SentEmail);
		return new Response(
			JSON.stringify({
				success: true,
				errors: [],
				messages: [],
				result: {
					delivered: [],
					message_id: "msg_test",
					permanent_bounces: [],
					queued: [],
					suppressed_recipients: [],
				},
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;
	return {
		sent,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

async function signUp(email: string, callbackURL?: string): Promise<string> {
	const auth = await createAuth(getEnvFromProcess());
	const res = await auth.handler(
		new Request("http://localhost/api/auth/sign-up/email", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				email,
				password: "welcomepassword99",
				name: "Ada",
				...(callbackURL ? { callbackURL } : {}),
			}),
		}),
	);
	expect(res.status).toBe(200);
	const body = (await res.json()) as { user?: { id?: string } };
	if (!body.user?.id) throw new Error("signup returned no user id");
	return body.user.id;
}

async function waitForEmail(sent: SentEmail[], to: string): Promise<SentEmail> {
	for (let i = 0; i < 100; i++) {
		const email = sent.find((e) => e.to === to);
		if (email) return email;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`no welcome email sent to ${to}`);
}

async function personalSlug(userId: string): Promise<string> {
	const rows = (await getTestDb()`
    SELECT o.slug FROM "organization" o
    JOIN "member" m ON m."organizationId" = o.id
    WHERE m."userId" = ${userId}
    LIMIT 1
  `) as unknown as Array<{ slug: string }>;
	if (!rows[0]) throw new Error("no personal workspace");
	return rows[0].slug;
}

describe("signup welcome email", () => {
	const saved: Record<string, string | undefined> = {};
	let capture: ReturnType<typeof captureEmails>;

	beforeEach(async () => {
		await cleanupTestDatabase();
		for (const [key, value] of Object.entries({
			...EMAIL_ENV,
			BETTER_AUTH_SECRET: "a".repeat(64),
		})) {
			saved[key] = process.env[key];
			process.env[key] = value;
		}
		clearAuthCacheForTests();
		capture = captureEmails();
	});

	afterEach(() => {
		capture.restore();
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		clearAuthCacheForTests();
	});

	it("links a direct signup to the first task on its workspace Home", async () => {
		const userId = await signUp("direct@welcome.test");
		const email = await waitForEmail(capture.sent, "direct@welcome.test");
		const slug = await personalSlug(userId);

		expect(email.html).toContain(`href="http://localhost/${slug}"`);
		expect(email.text).toContain("Save what you know about me");
		expect(email.html).not.toContain("chatgpt.com");
	});

	it("links a ChatGPT consent signup into ChatGPT with the task pre-filled", async () => {
		const consent = new URL("http://localhost/oauth/consent");
		consent.searchParams.set("client_id", "mcp_client_test");
		consent.searchParams.set("client_name", "ChatGPT");
		consent.searchParams.set(
			"redirect_uri",
			"https://chatgpt.com/connector/oauth/test-callback",
		);
		const userId = await signUp("chatgpt@welcome.test", consent.href);
		const email = await waitForEmail(capture.sent, "chatgpt@welcome.test");
		const slug = await personalSlug(userId);

		const start = email.html.indexOf('href="https://chatgpt.com/?q=');
		expect(start).toBeGreaterThanOrEqual(0);
		const href = email.html.slice(start + 6, email.html.indexOf('"', start + 6));
		const prompt = new URL(href.replaceAll("&amp;", "&")).searchParams.get("q");
		expect(prompt).toContain("Save what you know about me");
		expect(prompt).toContain(`Use my Lobu workspace "${slug}".`);
		expect(email.text).toContain("Try it in ChatGPT");
	});

	it("keeps the Home link when a consent redirect is not a known assistant", async () => {
		const consent = new URL("http://localhost/oauth/consent");
		consent.searchParams.set("client_name", "ChatGPT");
		consent.searchParams.set("redirect_uri", "https://chatgpt.example/callback");
		await signUp("spoof@welcome.test", consent.href);
		const email = await waitForEmail(capture.sent, "spoof@welcome.test");

		expect(email.html).not.toContain("chatgpt.com");
		expect(email.text).toContain("Open your first task");
	});
});
