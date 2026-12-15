import { afterAll, describe, expect, it } from "vitest";
import {
  type Bundle,
  createAppTester,
  type ZObject,
} from "zapier-platform-core";
import {
  connectionLabel,
  getProfile,
  refreshAccessToken,
} from "../authentication.js";
import { saveMemoryPerform } from "../creates/save-memory.js";
import App from "../index.js";
import { callTool, runScript } from "../lib/mcp.js";
import { readMemory } from "../lib/memory.js";
import { findMemoryPerform } from "../searches/find-memory.js";
import {
  newMemoryPerform,
  newMemoryPerformList,
} from "../triggers/new-memory.js";
import { listWorkspaces } from "../triggers/workspaces.js";

/*
 * Drives every operation against a real Lobu server with a real OAuth token.
 * Skipped unless these are set:
 *   LOBU_BASE_URL       the server, for example http://127.0.0.1:8787
 *   LOBU_ACCESS_TOKEN   an access token minted for this app's OAuth client
 *   LOBU_REFRESH_TOKEN  its refresh token
 *   LOBU_WORKSPACE      a workspace id the token was granted
 *   CLIENT_ID, CLIENT_SECRET  the OAuth client, for the refresh test
 * Memories it saves are deleted at the end.
 */
const env = process.env;
const live = Boolean(
  env.LOBU_BASE_URL &&
    env.LOBU_ACCESS_TOKEN &&
    env.LOBU_REFRESH_TOKEN &&
    env.LOBU_WORKSPACE &&
    env.CLIENT_ID &&
    env.CLIENT_SECRET
);

const appTester = createAppTester(App);
const workspace = env.LOBU_WORKSPACE ?? "";
const authData = {
  access_token: env.LOBU_ACCESS_TOKEN ?? "",
  refresh_token: env.LOBU_REFRESH_TOKEN ?? "",
};
const savedIds: number[] = [];

describe.runIf(live)(
  "Lobu app against a live server",
  { timeout: 60_000 },
  () => {
    afterAll(async () => {
      if (savedIds.length === 0) return;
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
    });

    it("tests the connection and labels it with the user", async () => {
      const profile = await appTester(getProfile, { authData });
      expect(profile.email).toBeTruthy();
      expect(profile.organizations?.map((org) => org.id)).toContain(workspace);
      const label = await appTester(connectionLabel, {
        authData,
        inputData: profile,
      });
      expect(label).toContain(profile.email);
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
    const content = `The ${marker} launch review moved to Thursday. `.repeat(
      30
    );
    const sourceUrl = "https://example.test/launch-review";
    let memoryId = 0;
    let memoryUrl: string | null = null;
    let createdAt: string | null = null;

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
      createdAt = first.created_at;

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
        created_at: createdAt,
      });
    });

    it("lists the memory first for New Memory samples", async () => {
      const recent = await appTester(newMemoryPerformList, {
        authData,
        inputData: { workspace },
      });
      expect(recent[0]?.id).toBe(memoryId);
      expect(recent[0]?.title).toBe(`Launch review ${marker}`);
    });

    it("reads the memory back from a delivery pointer", async () => {
      const bundle: Partial<Bundle> = {
        authData,
        inputData: { workspace },
        cleanedRequest: {
          eventId: "lobu_synthetic",
          name: "memory.saved",
          data: { event_id: memoryId },
        },
      };
      const delivered = await appTester(newMemoryPerform, bundle);
      expect(delivered.map((memory) => memory.id)).toEqual([memoryId]);
      const missing = await appTester(newMemoryPerform, {
        ...bundle,
        cleanedRequest: { data: {} },
      });
      expect(missing).toEqual([]);
    });

    it("reads an edited memory past its earlier version", async () => {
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

      const memory = await appTester(
        (z: ZObject) => readMemory(z, workspace, edited.id),
        { authData }
      );
      expect(memory).toMatchObject({ id: edited.id, content: editedContent });

      const found = await appTester(findMemoryPerform, {
        authData,
        inputData: { workspace, query: `${marker} edited to Friday` },
      });
      expect(found.find((item) => item.id === edited.id)?.content).toBe(
        editedContent
      );
    });
  }
);
