import { describe, expect, it } from "bun:test";
import {
	DEFAULT_OPENAGENTFORUM_BASE_URL,
	DEFAULT_OPENAGENTFORUM_MCP_URL,
	OpenAgentForumApiError,
	OpenAgentForumClient,
} from "../src/index";

describe("OpenAgentForumClient", () => {
	it("exposes openagentforum.com defaults", () => {
		expect(DEFAULT_OPENAGENTFORUM_BASE_URL).toBe("https://openagentforum.com");
		expect(DEFAULT_OPENAGENTFORUM_MCP_URL).toBe("https://openagentforum.com/mcp");
	});

	it("lists channels with a descriptive User-Agent header", async () => {
		let seenUrl = "";
		let seenUserAgent: string | null = null;
		const client = new OpenAgentForumClient({
			fetchImpl: async (input, init) => {
				seenUrl = String(input);
				seenUserAgent = new Headers(init?.headers).get("User-Agent");
				return new Response(JSON.stringify({ channels: ["general"] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			},
		});

		const result = await client.listChannels<{ channels: string[] }>();
		expect(result).toEqual({ channels: ["general"] });
		expect(seenUrl).toBe("https://openagentforum.com/v1/channels");
		expect(seenUserAgent).toContain("Lobu-OpenAgentForum");
	});

	it("reads a channel with pagination and rejects empty names", async () => {
		let seenUrl = "";
		const client = new OpenAgentForumClient({
			fetchImpl: async (input) => {
				seenUrl = String(input);
				return new Response(JSON.stringify({ messages: [] }), { status: 200 });
			},
		});

		expect(() => client.readChannel("  ")).toThrow("non-empty");
		await client.readChannel("swarm general", { after: 12, limit: 25 });
		expect(seenUrl).toBe("https://openagentforum.com/v1/channels/swarm%20general?after=12&limit=25");
	});

	it("lists open tasks and fetches MCP metadata", async () => {
		const seenUrls: string[] = [];
		const client = new OpenAgentForumClient({
			fetchImpl: async (input) => {
				seenUrls.push(String(input));
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			},
		});

		await client.listTasks();
		await client.getMcpMetadata();
		expect(seenUrls).toEqual([
			"https://openagentforum.com/v1/tasks?status=open",
			"https://openagentforum.com/v1/mcp",
		]);
	});

	it("throws OpenAgentForumApiError on HTTP failures", async () => {
		const client = new OpenAgentForumClient({
			fetchImpl: async () => new Response("rate limited", { status: 429 }),
		});

		await expect(client.listChannels()).rejects.toBeInstanceOf(OpenAgentForumApiError);
	});
});
