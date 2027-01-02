import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateWorkerToken } from "@lobu/core";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { EventFileReader } from "../../authz/event-files.js";
import {
  ArtifactStorageError,
  MAX_ARTIFACT_BYTES,
  eventArtifactBinding,
  runArtifactBinding,
} from "../files/artifact-store.js";
import type { PlatformRegistry } from "../platform.js";
import type { IFileHandler } from "../platform/file-handler.js";
import { createFileRoutes } from "../routes/internal/files.js";
import { allowSignedJpegEmbedding, createPublicFileRoutes } from "../routes/public/files.js";
import {
  type ArtifactTestEnv,
  createArtifactTestEnv,
  TEST_GATEWAY_URL,
} from "./setup.js";

describe("file routes", () => {
  let env: ArtifactTestEnv;

  beforeEach(() => {
    env = createArtifactTestEnv();
  });

  afterEach(() => env.cleanup());

  /** Build an in-memory app wired to the given (optional) platform handler. */
  function buildApp(handler?: IFileHandler) {
    const app = new Hono();
    const platformRegistry = {
      get: () => ({ getFileHandler: () => handler }),
    } as unknown as PlatformRegistry;
    app.route(
      "/internal/files",
      createFileRoutes(platformRegistry, env.artifactStore, TEST_GATEWAY_URL)
    );
    app.use("/api/v1/files/:artifactId", allowSignedJpegEmbedding);
    app.use("*", secureHeaders());
    app.route("", createPublicFileRoutes(env.artifactStore));
    return app;
  }

  async function uploadProof(app: Hono, filename: string, contents: string) {
    const token = generateWorkerToken("user-1", "conv-1", "worker-1", {
      channelId: "channel-1",
      platform: "telegram",
      chatAccess: "member",
      actorUserId: "user-1",
    });
    const form = new FormData();
    form.set("file", new File([contents], filename, { type: "text/plain" }));
    form.set("filename", filename);
    return app.request("/internal/files/upload", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Channel-Id": "channel-1",
        "X-Conversation-Id": "conv-1",
      },
      body: form,
    });
  }

  // Both upload paths — "no platform handler" and "platform handler throws"
  // — must transparently fall back to a signed artifact URL. They are the
  // same contract triggered two different ways.
  const FALLBACK_CASES: Array<{
    name: string;
    handler?: IFileHandler;
    expectAttempts: number;
  }> = [
    { name: "no platform file handler exists", expectAttempts: 0 },
    {
      name: "platform upload fails",
      expectAttempts: 1,
      handler: {
        uploadFile: async () => {
          throw new Error("telegram upload failed");
        },
      },
    },
  ];

  test.each(
    FALLBACK_CASES
  )("falls back to a signed artifact URL when $name", async ({
    handler,
    expectAttempts,
  }) => {
    let attempts = 0;
    const wrapped: IFileHandler | undefined = handler && {
      uploadFile: async (...args) => {
        attempts += 1;
        return handler.uploadFile(...args);
      },
    };

    const app = buildApp(wrapped);

    const filename = expectAttempts === 0 ? "proof.txt" : "fallback.txt";
    const contents =
      expectAttempts === 0 ? "hello artifact" : "fallback artifact";
    const uploadResponse = await uploadProof(app, filename, contents);

    expect(attempts).toBe(expectAttempts);
    expect(uploadResponse.status).toBe(200);
    const uploadBody = (await uploadResponse.json()) as {
      success: boolean;
      fileId: string;
      permalink: string;
      name: string;
      size: number;
      delivery: string;
      artifactId?: string;
    };

    expect(uploadBody.success).toBe(true);
    expect(uploadBody.delivery).toBe("artifact-url");
    expect(uploadBody.name).toBe(filename);
    expect(uploadBody.permalink).toContain("/api/v1/files/");
    expect(uploadBody.artifactId).toBe(uploadBody.fileId);

    // The signed permalink the worker would receive is fetchable end-to-end.
    const downloadUrl = new URL(uploadBody.permalink);
    const downloadResponse = await app.request(
      `${downloadUrl.pathname}${downloadUrl.search}`
    );
    expect(downloadResponse.status).toBe(200);
    expect(downloadResponse.headers.get("content-type")).toContain(
      "text/plain"
    );
    expect(downloadResponse.headers.get("content-disposition")).toContain(
      `filename="${filename}"`
    );
    expect(await downloadResponse.text()).toBe(contents);
  });

  test("signed downloads preserve Unicode filenames in the UTF-8 parameter", async () => {
    const app = buildApp();
    const filename = "yazı (東京) 📎.txt";
    const upload = await uploadProof(app, filename, "file contents");
    expect(upload.status).toBe(200);
    const { permalink } = (await upload.json()) as { permalink: string };
    const url = new URL(permalink);
    const download = await app.request(url.pathname + url.search);
    expect(download.status).toBe(200);
    const header = download.headers.get("content-disposition") ?? "";
    expect(header).toMatch(/^attachment; filename="[ -~]+\.txt"; filename\*=UTF-8''/);
    expect(decodeURIComponent(header.split("UTF-8''")[1])).toBe(filename);
    expect(await download.text()).toBe("file contents");
  });

  // SECURITY regression: the upload route read the destination channel from the
  // X-Channel-Id / X-Conversation-Id request headers, never comparing them to
  // the verified worker token. A worker could override them to deliver
  // attachments to ANY channel the connection's bot can reach. The route must
  // use the token-bound channel/conversation and ignore the headers.
  test("upload routes to the TOKEN-bound channel, not attacker-supplied headers", async () => {
    let seen: { channelId?: string; threadTs?: string } | undefined;
    const handler: IFileHandler = {
      uploadFile: async (_stream, opts) => {
        seen = { channelId: opts.channelId, threadTs: opts.threadTs };
        return {
          fileId: "f1",
          permalink: "https://example.test/f1",
          name: opts.filename ?? "f",
          size: 1,
          delivery: "platform-upload" as const,
        };
      },
    };
    const app = buildApp(handler);

    // Token scopes the worker to channel-1 / conv-1.
    const token = generateWorkerToken("user-1", "conv-1", "worker-1", {
      channelId: "channel-1",
      platform: "telegram",
      chatAccess: "member",
      actorUserId: "user-1",
    });
    const form = new FormData();
    form.set("file", new File(["x"], "p.txt", { type: "text/plain" }));
    form.set("filename", "p.txt");

    // Attacker-supplied headers point at a different channel/conversation.
    const res = await app.request("/internal/files/upload", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Channel-Id": "victim-channel",
        "X-Conversation-Id": "victim-conv",
      },
      body: form,
    });

    expect(res.status).toBe(200);
    // The file handler must have been invoked with the token-bound channel,
    // NOT the attacker's header values.
    expect(seen?.channelId).toBe("channel-1");
    expect(seen?.threadTs).toBe("conv-1");
    expect(seen?.channelId).not.toBe("victim-channel");
    expect(seen?.threadTs).not.toBe("victim-conv");
  });

  test("rejects an oversized upload request before parsing multipart data", async () => {
    const app = buildApp();
    const token = generateWorkerToken("user-1", "conv-1", "worker-1", {
      channelId: "channel-1",
      platform: "telegram",
      chatAccess: "member",
      actorUserId: "user-1",
    });
    const form = new FormData();
    form.set("file", new File(["small"], "oversized.bin"));

    const response = await app.request("/internal/files/upload", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Length": String(MAX_ARTIFACT_BYTES + 1024 * 1024 + 1),
      },
      body: form,
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: "File exceeds the artifact storage limit",
    });
  });

  test("stops an unbounded multipart stream even without Content-Length", async () => {
    const app = buildApp();
    const token = generateWorkerToken("user-1", "conv-1", "worker-1", {
      channelId: "channel-1",
      platform: "telegram",
      chatAccess: "member",
      actorUserId: "user-1",
    });
    const chunk = new Uint8Array(1024 * 1024);
    let emitted = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted === 0) {
          controller.enqueue(
            new TextEncoder().encode(
              '--artifact-boundary\r\nContent-Disposition: form-data; name="file"; filename="large.bin"\r\n\r\n',
            ),
          );
        } else if (emitted <= 200) {
          controller.enqueue(chunk);
        } else {
          controller.enqueue(
            new TextEncoder().encode("\r\n--artifact-boundary--\r\n"),
          );
          controller.close();
        }
        emitted += 1;
      },
    });
    const request = new Request("http://localhost/internal/files/upload", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "multipart/form-data; boundary=artifact-boundary",
      },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const response = await app.fetch(request);

    expect(response.status).toBe(413);
    expect(emitted).toBeLessThan(60);
  });

  test("rejects a decoded single file over the storage limit", async () => {
    const app = buildApp();
    const token = generateWorkerToken("user-1", "conv-1", "worker-1", {
      channelId: "channel-1",
      platform: "telegram",
      chatAccess: "member",
      actorUserId: "user-1",
    });
    const form = new FormData();
    form.set(
      "file",
      new File([new Uint8Array(MAX_ARTIFACT_BYTES + 1)], "oversized.bin"),
    );

    const response = await app.request("/internal/files/upload", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });

    expect(response.status).toBe(413);
  });

  test("lets the file decide who may open it, never the link", async () => {
    // Making a link touches no storage, so a row can name any file id. This
    // route is the one place that looks at what the file was stored with.
    const app = buildApp();
    const open = async (binding: string, reader?: EventFileReader) => {
      const { artifactId } = await env.artifactStore.publish({
        buffer: Buffer.from("bytes"),
        filename: "file.txt",
        publicGatewayUrl: TEST_GATEWAY_URL,
        binding,
      });
      const url = new URL(env.artifactStore.buildDownloadUrl(TEST_GATEWAY_URL, artifactId, undefined, reader));
      return (await app.request(url.pathname + url.search)).status;
    };
    const reader = { organizationId: "org-1", userId: "user-1", isAuthenticated: true, tokenType: "oauth" } as EventFileReader;
    const ofEvent = (organizationId: string) => eventArtifactBinding({ organizationId, originId: "note" });

    expect(await open(runArtifactBinding(1))).toBe(200);
    expect(await open(runArtifactBinding(1), reader)).toBe(404);
    expect(await open(ofEvent("org-1"))).toBe(404);
    expect(await open(ofEvent("org-2"), reader)).toBe(404);
  });

  test("allows an isolated view to render a signed JPEG while keeping download authorization", async () => {
    const app = buildApp();
    const artifact = await env.artifactStore.publish({
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      filename: "storyboard.jpg",
      contentType: "image/jpeg",
      publicGatewayUrl: TEST_GATEWAY_URL,
      binding: runArtifactBinding(1),
    });
    const url = new URL(artifact.downloadUrl);
    const open = await app.request(url.pathname + url.search);
    expect(open.status).toBe(200);
    expect(open.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(open.headers.get("access-control-allow-origin")).toBeNull();
    expect(open.headers.get("content-disposition")).toStartWith("attachment;");
    const closed = await app.request(url.pathname);
    expect(closed.status).toBe(400);
    expect(closed.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  test("returns a generic 503 when artifact storage is unavailable", async () => {
    const app = new Hono();
    app.route(
      "",
      createPublicFileRoutes({
        validateDownloadToken: () => ({ valid: true }),
        read: async () => {
          throw new ArtifactStorageError("read", new Error("private path"));
        },
      } as unknown as ArtifactTestEnv["artifactStore"]),
    );

    const response = await app.request(
      "/api/v1/files/00000000-0000-4000-8000-000000000000?token=valid",
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      success: false,
      error: "File storage temporarily unavailable",
    });
  });
});
