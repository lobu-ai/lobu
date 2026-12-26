import { describe, expect, it } from "bun:test";
import { parsePlatformsQuery } from "../../rest-api";
import { GetContentSchema } from "../../tools/get_content/schema";
import { validateToolArgs } from "../../tools/validate-args";
import { ToolUserError } from "../../utils/errors";

/**
 * REST wrappers pass args straight into getContent (withValidatedArgs).
 * After rejectUnknownKeys (#1836), any key not on GetContentSchema 400s —
 * including always-present booleans like legacy include_classifications=false.
 */
describe("read_knowledge REST → tool arg contract", () => {
	it("accepts the public list shape REST must emit (no plural, platforms only)", () => {
		const coerced = validateToolArgs("read_knowledge", GetContentSchema, {
			sort_by: "date",
			sort_order: "desc",
			include_classification: "summary",
			limit: 1,
			offset: 0,
			platforms: ["slack"],
		});
		expect(coerced).toMatchObject({
			include_classification: "summary",
			platforms: ["slack"],
			limit: 1,
		});
		expect(coerced).not.toHaveProperty("include_classifications");
		expect(coerced).not.toHaveProperty("platform");
	});

	it("accepts but does not advertise the private Connected App activity filter", () => {
		expect(
			validateToolArgs("read_knowledge", GetContentSchema, {
				client_ids: ["chatgpt-registration"],
				mcp_activity_id: "chatgpt-conversation",
			}),
		).toMatchObject({
			client_ids: ["chatgpt-registration"],
			mcp_activity_id: "chatgpt-conversation",
		});

		try {
			validateToolArgs("read_knowledge", GetContentSchema, { typo: true });
			expect.unreachable("should reject");
		} catch (err) {
			expect(err).toBeInstanceOf(ToolUserError);
			expect((err as ToolUserError).message).not.toContain("mcp_activity_id");
		}
	});

	it("parsePlatformsQuery maps singular platform into platforms[]", () => {
		expect(parsePlatformsQuery(undefined, "slack")).toEqual(["slack"]);
		expect(parsePlatformsQuery("telegram,discord", undefined)).toEqual([
			"telegram",
			"discord",
		]);
		expect(parsePlatformsQuery("telegram", "slack")).toEqual([
			"telegram",
			"slack",
		]);
		expect(parsePlatformsQuery("slack", "slack")).toEqual(["slack"]);
		expect(parsePlatformsQuery(undefined, undefined)).toBeUndefined();
	});
});
