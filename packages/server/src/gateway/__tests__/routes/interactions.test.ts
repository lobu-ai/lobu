import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { generateWorkerToken } from "@lobu/core";
import { getDb } from "../../../db/client.js";
import { orgContext } from "../../../lobu/stores/org-context.js";
import { insertEvent } from "../../../utils/insert-event.js";
import { createInteractionRoutes } from "../../routes/internal/interactions.js";
import { resetTestDatabase, seedAgentRow } from "../helpers/db-setup.js";

describe("interaction routes", () => {
  let originalKey: string | undefined;
  let mockInteractionService: any;
  let router: ReturnType<typeof createInteractionRoutes>;

  beforeEach(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    mockInteractionService = {
      postQuestion: mock(() => Promise.resolve({ id: "interaction-123" })),
      postLinkButton: mock(() => Promise.resolve({ id: "link-123" })),
      postDurableApprovalCard: mock(() => Promise.resolve({ id: "appr-123" })),
    };

    router = createInteractionRoutes(mockInteractionService);
  });

  afterEach(() => {
    if (originalKey !== undefined) {
      process.env.ENCRYPTION_KEY = originalKey;
    } else {
      delete process.env.ENCRYPTION_KEY;
    }
  });

  describe("POST /internal/interactions/create", () => {
    test("returns 401 without auth header", async () => {
      const res = await router.request("/internal/interactions/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: "test?", options: [] }),
      });
      expect(res.status).toBe(401);
    });

    test("returns 401 with invalid token", async () => {
      const res = await router.request("/internal/interactions/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer invalid-token",
        },
        body: JSON.stringify({ question: "test?", options: [] }),
      });
      expect(res.status).toBe(401);
    });

    describe("tool_approval", () => {
      const CONVERSATION = "org-a-conversation";

      beforeEach(async () => {
        await resetTestDatabase();
        await seedAgentRow("agent-a", { organizationId: "org-a" });
        await seedAgentRow("agent-b", { organizationId: "org-b" });
      });

      async function pendingApproval(organizationId: string): Promise<number> {
        const [run] = await getDb()<{ id: number }>`
          INSERT INTO runs (organization_id, run_type, status, created_at)
          VALUES (${organizationId}, 'internal', 'pending', NOW())
          RETURNING id
        `;
        const runId = Number(run!.id);
        await orgContext.run({ organizationId }, () =>
          insertEvent({
            entityIds: [],
            organizationId,
            originId: `run_${runId}_pending`,
            title: "pending approval",
            content: "Builder requested a change",
            semanticType: "operation",
            runId,
            interactionType: "approval",
            interactionStatus: "pending",
            metadata: { conversationId: `${organizationId}-original` },
          })
        );
        return runId;
      }

      async function stampedConversation(runId: number): Promise<string | null> {
        const [event] = await getDb()<{ conversation_id: string | null }>`
          SELECT metadata->>'conversationId' AS conversation_id
          FROM events WHERE run_id = ${runId}
        `;
        return event!.conversation_id;
      }

      const postApproval = (runId: unknown) =>
        router.request("/internal/interactions/create", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${generateWorkerToken("user-a", CONVERSATION, "deployment-a", {
              organizationId: "org-a",
              agentId: "agent-a",
              platform: "api",
              channelId: "channel-a",
            })}`,
          },
          body: JSON.stringify({ interactionType: "tool_approval", runId, action: "update" }),
        });

      test("stamps the conversation only onto the worker's own organization's approval", async () => {
        const own = await pendingApproval("org-a");
        const foreign = await pendingApproval("org-b");

        expect((await postApproval(own)).status).toBe(200);
        expect(await stampedConversation(own)).toBe(CONVERSATION);

        expect((await postApproval(foreign)).status).toBe(200);
        expect(await stampedConversation(foreign)).toBe("org-b-original");
      });

      test.each([undefined, null, "abc", 0, -1, 1.5])(
        "refuses runId %p before posting a card nobody could act on",
        async (runId) => {
          expect((await postApproval(runId)).status).toBe(400);
          expect(mockInteractionService.postDurableApprovalCard).not.toHaveBeenCalled();
        }
      );
    });
  });
});
