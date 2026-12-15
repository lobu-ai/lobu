import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAppTester, type ZObject } from "zapier-platform-core";
import { getProfile, refreshAccessToken } from "../authentication.js";
import { saveMemoryPerform } from "../creates/save-memory.js";
import App from "../index.js";
import { callTool, runScript } from "../lib/mcp.js";
import { findMemoryPerform } from "../searches/find-memory.js";
import { newMemoryPerform } from "../triggers/new-memory.js";
import { listWorkspaces } from "../triggers/workspaces.js";

/*
 * Drives every operation against a real Lobu server with a real OAuth token.
 * Skipped unless these are set:
 *   LOBU_BASE_URL       the server, for example http://127.0.0.1:8787
 *   LOBU_ACCESS_TOKEN   an access token minted for this app's OAuth client
 *   LOBU_REFRESH_TOKEN  its refresh token
 *   LOBU_WORKSPACE      a workspace id the token was granted
 *   CLIENT_ID, CLIENT_SECRET  the OAuth client, for the refresh test
 *   LOBU_ADMIN_TOKEN    a token with admin access to the same workspace, to
 *                       change its memory kinds, which this app cannot do
 * Memories it saves are deleted and the memory kinds restored at the end.
 */
const env = process.env;
const live = Boolean(
  env.LOBU_BASE_URL &&
    env.LOBU_ACCESS_TOKEN &&
    env.LOBU_REFRESH_TOKEN &&
    env.LOBU_WORKSPACE &&
    env.CLIENT_ID &&
    env.CLIENT_SECRET &&
    env.LOBU_ADMIN_TOKEN
);

const appTester = createAppTester(App);
const workspace = env.LOBU_WORKSPACE ?? "";
const authData = {
  access_token: env.LOBU_ACCESS_TOKEN ?? "",
  refresh_token: env.LOBU_REFRESH_TOKEN ?? "",
};
const savedIds: number[] = [];

/** The kinds save_memory accepts in a workspace, or null for any kind. */
type MemoryKinds = Record<string, unknown> | null;

function setMemoryKinds(kinds: MemoryKinds) {
  return appTester(
    (z: ZObject) =>
      runScript(z, {
        tool: "run_sdk",
        title: "Set memory kinds for a Zapier test",
        input: { workspace, kinds },
        body: `  const ws = await client.org(input.workspace);
  return ws.entitySchema.updateType({ slug: "$member", event_kinds: input.kinds });`,
      }),
    { authData: { access_token: env.LOBU_ADMIN_TOKEN ?? "" } }
  );
}

/**
 * Records Lobu keeps for itself that, like saved memories, have no
 * connection: one per tool call (this poll's own included) and the change log.
 */
function platformRecords(memories: Array<{ kind: string | null }>) {
  return memories.filter(({ kind }) => kind === "audit" || kind === "change");
}

describe.runIf(live)(
  "Lobu app against a live server",
  { timeout: 60_000 },
  () => {
    let originalKinds: MemoryKinds | undefined;

    beforeAll(async () => {
      originalKinds = await appTester(
        (z: ZObject) =>
          runScript<MemoryKinds>(z, {
            tool: "query_sdk",
            title: "Read memory kinds for a Zapier test",
            input: { workspace },
            body: `  const ws = await client.org(input.workspace);
  const { entity_type } = await ws.entitySchema.getType("$member");
  return entity_type.event_kinds;`,
          }),
        { authData }
      );
    });

    afterAll(async () => {
      try {
        if (savedIds.length > 0) {
          await appTester(
            (z: ZObject) =>
              runScript(z, {
                tool: "run_sdk",
                title: "Delete Zapier test memories",
                input: { workspace, ids: savedIds },
                body: `  const ws = await client.org(input.workspace);
  return ws.knowledge.delete({ content_ids: input.ids });`,
              }),
            { authData }
          );
        }
      } finally {
        if (originalKinds !== undefined) await setMemoryKinds(originalKinds);
      }
    });

    it("tests the connection and returns the email for its label", async () => {
      const profile = await appTester(getProfile, { authData });
      expect(profile.email).toBeTruthy();
      expect(profile.organizations?.map((org) => org.id)).toContain(workspace);
    });

    it("lists the granted workspaces for the dropdown", async () => {
      const workspaces = await appTester(listWorkspaces, { authData });
      expect(workspaces.map((item) => item.id)).toContain(workspace);
    });

    it("refreshes the access token and the new token works", async () => {
      const refreshed = await appTester(refreshAccessToken, { authData });
      expect(refreshed.access_token).toBeTruthy();
      expect(refreshed.access_token).not.toBe(authData.access_token);
      const profile = await appTester(getProfile, {
        authData: { ...authData, ...refreshed },
      });
      expect(profile.sub).toBeTruthy();
      authData.access_token = String(refreshed.access_token);
    });

    const marker = `zapier-live-${Date.now()}`;
    // Over 4,000 characters, where Lobu's listings cut text short.
    const content = `The ${marker} launch review moved to Thursday. `.repeat(
      100
    );
    const sourceUrl = "https://example.test/launch-review";
    let memoryId = 0;
    let memoryUrl: string | null = null;

    it("saves a memory once per deduplication key", async () => {
      const inputData = {
        workspace,
        content,
        title: `Launch review ${marker}`,
        kind: "decision",
        source_url: sourceUrl,
        idempotency_key: marker,
      };
      const first = await appTester(saveMemoryPerform, { authData, inputData });
      expect(first.id).toBeGreaterThan(0);
      expect(first.kind).toBe("decision");
      expect(first.created).toBe(true);
      expect(first.content).toBe(content);
      expect(first.title).toBe(inputData.title);
      expect(first.source_url).toBe(sourceUrl);
      expect(first.url).toBeTruthy();
      expect(new Date(String(first.created_at)).toISOString()).toBe(
        first.created_at
      );
      savedIds.push(first.id);
      memoryId = first.id;
      memoryUrl = first.url;

      const retried = await appTester(saveMemoryPerform, {
        authData,
        inputData: {
          ...inputData,
          content: "This retry content must not be returned.",
          title: "Changed retry title",
          source_url: "https://example.test/retry",
        },
      });
      expect(retried).toEqual({ ...first, created: false });
    });

    it("finds the memory by its text", async () => {
      const found = await appTester(findMemoryPerform, {
        authData,
        inputData: { workspace, query: `${marker} launch review` },
      });
      expect(found.map((memory) => memory.id)).toContain(memoryId);
      expect(found.find((memory) => memory.id === memoryId)).toMatchObject({
        title: `Launch review ${marker}`,
        content,
        kind: "decision",
        url: memoryUrl,
        source_url: sourceUrl,
      });
    });

    it("polls the memory first for New Memory", async () => {
      const recent = await appTester(newMemoryPerform, {
        authData,
        inputData: { workspace },
      });
      expect(recent[0]).toMatchObject({
        id: String(memoryId),
        title: `Launch review ${marker}`,
        content,
        url: memoryUrl,
      });
    });

    it("treats an edited memory as a new memory", async () => {
      const editedContent = `The ${marker} launch review was edited to Friday.`;
      const edited = await appTester(
        (z: ZObject) =>
          callTool<{ id: number }>(z, "save_memory", {
            workspace,
            content: editedContent,
            title: `Launch review ${marker}`,
            semantic_type: "decision",
            supersedes_event_id: memoryId,
          }),
        { authData }
      );
      savedIds.push(edited.id);
      expect(edited.id).not.toBe(memoryId);

      const recent = await appTester(newMemoryPerform, {
        authData,
        inputData: { workspace },
      });
      expect(recent[0]).toMatchObject({
        id: String(edited.id),
        content: editedContent,
      });
      expect(recent.map((item) => item.id)).not.toContain(String(memoryId));

      const found = await appTester(findMemoryPerform, {
        authData,
        inputData: { workspace, query: `${marker} edited to Friday` },
      });
      expect(found.find((item) => item.id === edited.id)?.content).toBe(
        editedContent
      );
    });

    it("returns the content of a save too large to echo back", async () => {
      // Past 480 KiB, save_memory answers with a receipt without the content.
      const large = `${marker} `.repeat(20_000);
      const saved = await appTester(saveMemoryPerform, {
        authData,
        inputData: { workspace, content: large, source_url: sourceUrl },
      });
      savedIds.push(saved.id);
      expect(saved.content).toBe(large);
      expect(saved.source_url).toBe(sourceUrl);
    });

    it("polls saved memories, not tool calls, when any kind is accepted", async () => {
      await setMemoryKinds(null);
      const saved = await appTester(saveMemoryPerform, {
        authData,
        inputData: { workspace, content: `The ${marker} any-kind note.` },
      });
      savedIds.push(saved.id);

      const recent = await appTester(newMemoryPerform, {
        authData,
        inputData: { workspace },
      });
      expect(recent[0]).toMatchObject({ id: String(saved.id), kind: "note" });
      expect(platformRecords(recent)).toEqual([]);
    });

    it("polls a memory saved with a kind the workspace added", async () => {
      const kind = `zapier_live_${Date.now()}`;
      await setMemoryKinds({
        ...originalKinds,
        [kind]: { description: "A kind added by the Zapier live test" },
      });
      const saved = await appTester(saveMemoryPerform, {
        authData,
        inputData: { workspace, content: `The ${marker} custom note.`, kind },
      });
      savedIds.push(saved.id);
      expect(saved.kind).toBe(kind);

      const recent = await appTester(newMemoryPerform, {
        authData,
        inputData: { workspace },
      });
      expect(recent[0]).toMatchObject({ id: String(saved.id), kind });
      expect(platformRecords(recent)).toEqual([]);
    });
  }
);
