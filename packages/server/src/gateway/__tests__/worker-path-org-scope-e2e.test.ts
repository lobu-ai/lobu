/**
 * End-to-end proof (real Postgres store, no mocks) that the worker-dispatch
 * model-resolution path resolves the CALLER's org when a shared agent id
 * (lobu-builder) exists in multiple orgs.
 *
 * This reproduces the original Slack-bot bug condition: two orgs both own an
 * agent id `lobu-builder`, each with a different `models` list. The worker
 * path runs with NO ambient orgContext. Before the #1779 fix, `resolveAgentOptions`
 * fell to an id-only read and returned an arbitrary org's model (the Gemini/Claude
 * 404). This drives the real resolver against the real store and asserts the
 * right model comes back — and that a deliberately unscoped read fails closed.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateWorkerToken } from "@lobu/core";
import { Hono } from "hono";
import { createInferenceProvider } from "../../lobu/stores/provider-secrets.js";
import { createPostgresAgentConfigStore } from "../../lobu/stores/postgres-stores.js";
import { orgContext } from "../../lobu/stores/org-context.js";
import { AgentSettingsStore } from "../auth/settings/agent-settings-store.js";
import { createAudioRoutes } from "../routes/internal/audio.js";
import { createImageRoutes } from "../routes/internal/images.js";
import { CoreServices } from "../services/core-services.js";
import { ImageGenerationService } from "../services/image-generation-service.js";
import { resolveAgentOptions } from "../services/platform-helpers.js";
import { TranscriptionService } from "../services/transcription-service.js";
import {
  ensureDbForGatewayTests,
  resetTestDatabase,
  seedAgentRow,
} from "./helpers/db-setup.js";

const AGENT = "lobu-builder";
const ORG_CLAUDE = "org-claude";
const ORG_GEMINI = "org-gemini";

describe("worker-path org scope (real store, shared agent id)", () => {
  let store: AgentSettingsStore;

  beforeAll(async () => {
    await ensureDbForGatewayTests();
  }, 60_000);

  beforeEach(async () => {
    await resetTestDatabase();
    store = new AgentSettingsStore(createPostgresAgentConfigStore());

    // Seed the same agent id in two orgs with different model lists.
    await seedAgentRow(AGENT, { organizationId: ORG_CLAUDE });
    await seedAgentRow(AGENT, { organizationId: ORG_GEMINI });
    await orgContext.run({ organizationId: ORG_CLAUDE }, () =>
      store.saveSettings(AGENT, {
        models: ["claude/claude-sonnet-4-6"],
      } as any),
    );
    await orgContext.run({ organizationId: ORG_GEMINI }, () =>
      store.saveSettings(AGENT, {
        models: ["gemini/gemini-2.5-flash"],
      } as any),
    );
  });

  test("resolveAgentOptions resolves the gemini org's model on the worker path (no ambient org)", async () => {
    // Exactly how the worker-dispatch path calls it: no ambient orgContext, org
    // passed as the explicit 4th arg. This is the fixed path.
    const resolved = await resolveAgentOptions(AGENT, {}, store, ORG_GEMINI);

    expect(resolved.model).toBe("gemini/gemini-2.5-flash");
    // Not the other org's Claude model — the mangled `gemini/claude/...` 404.
    expect(resolved.model).not.toBe("claude/claude-sonnet-4-6");
  });

  test("an unscoped read cannot return either org's model", async () => {
    const unscoped = await store.getSettings(AGENT);

    expect(unscoped).toBeNull();
  });

  test("each org resolves its own model independently", async () => {
    const gemini = await resolveAgentOptions(AGENT, {}, store, ORG_GEMINI);
    const claude = await resolveAgentOptions(AGENT, {}, store, ORG_CLAUDE);

    expect(gemini.model).toBe("gemini/gemini-2.5-flash");
    expect(claude.model).toBe("claude/claude-sonnet-4-6");
  });
});

describe("media calls spend the calling org's provider key (real store, shared agent id)", () => {
  const realFetch = globalThis.fetch;
  const app = new Hono();
  /** The Authorization header each provider call carried. */
  const sent: Array<string | null> = [];

  beforeAll(async () => {
    await ensureDbForGatewayTests();
    // The production org lookup and row reads, without booting a gateway.
    const core = Object.create(CoreServices.prototype) as any;
    const profiles = { getBestProfile: async () => null } as any;
    const source = core.buildInferenceProviderSource();
    const audio = new TranscriptionService(profiles, undefined, source);
    audio.setInferenceProviderCredentialSource(core.buildInferenceProviderCredentialSource());
    app.route("/", createAudioRoutes(audio));
    app.route("/", createImageRoutes(new ImageGenerationService(profiles, source)));
  }, 60_000);

  beforeEach(async () => {
    await resetTestDatabase();
    sent.length = 0;
    for (const organizationId of [ORG_CLAUDE, ORG_GEMINI]) {
      await seedAgentRow(AGENT, { organizationId });
      await createInferenceProvider({
        organizationId,
        slug: "chatgpt",
        kind: "chatgpt",
        apiKey: `key-of-${organizationId}`,
        capabilities: { tts: { model: "tts-test" }, image: { model: "image-test" } },
      });
    }
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ data: [{ b64_json: "AQID" }] });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const call = (path: string, body: unknown, organizationId?: string) =>
    app.request(path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${generateWorkerToken("u1", "conv-media", "media-deployment", {
          channelId: "c1",
          agentId: AGENT,
          ...(organizationId ? { organizationId } : {}),
        })}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  test.each([
    ["speech", "/internal/audio/synthesize", { text: "hello" }],
    ["image", "/internal/images/generate", { prompt: "a lighthouse" }],
  ])("%s uses the org named by the signed worker token", async (_name, path, body) => {
    expect((await call(path, body, ORG_CLAUDE)).status).toBe(200);
    expect((await call(path, body, ORG_GEMINI)).status).toBe(200);
    expect(sent).toEqual([`Bearer key-of-${ORG_CLAUDE}`, `Bearer key-of-${ORG_GEMINI}`]);
  });

  test("a token without an org gets no key when two orgs own the agent id", async () => {
    const res = await call("/internal/audio/synthesize", { text: "hello" });
    expect(res.status).toBe(400);
    expect(sent).toEqual([]);
  });
});
