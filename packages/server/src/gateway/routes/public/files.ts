#!/usr/bin/env bun

import { createLogger } from "@lobu/core";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { canStillReadEvent } from "../../../authz/event-attachment-reader.js";
import { redactedFailure, routeFailure } from "../../../diagnostics.js";
import type { ArtifactStore } from "../../files/artifact-store.js";

const logger = createLogger("public-files");

/**
 * Sandboxed workspace views have an opaque origin. Permit them to display a
 * JPEG only after the signed download route has authorized the file. Register
 * before secureHeaders so this exception runs after its default on unwind.
 */
export const allowSignedJpegEmbedding = createMiddleware(async (c, next) => {
  await next();
  if (c.req.method === "GET" && c.res.status === 200 &&
      c.res.headers.get("Content-Type") === "image/jpeg") {
    c.header("Cross-Origin-Resource-Policy", "cross-origin");
  }
});

export function createPublicFileRoutes(artifactStore: ArtifactStore): Hono {
  const router = new Hono();

  router.get("/api/v1/files/:artifactId", async (c) => {
    const artifactId = c.req.param("artifactId");
    const token = c.req.query("token");

    if (!artifactId || !token) {
      return c.json(
        { success: false, error: "Missing artifactId or token" },
        400
      );
    }

    const validation = artifactStore.validateDownloadToken(token, artifactId);
    if (!validation.valid) {
      return c.json(
        {
          success: false,
          error: `Invalid file token: ${validation.error || "unknown"}`,
        },
        401
      );
    }

    let artifact: Awaited<ReturnType<ArtifactStore["read"]>>;
    try {
      // An event link names the reader it was made for, up to a day ago. Losing
      // access to the event since then ends it, with the answer a missing file
      // gets. The link stored in the row itself names nobody and opens nothing.
      const allowed = validation.reader
        ? await canStillReadEvent(validation.reader)
        : !validation.binding?.startsWith("event:");
      if (!allowed) {
        return c.json({ success: false, error: "File not found" }, 404);
      }
      // When the token names a binding, the artifact must still belong to that
      // exact Lobu resource. This is the single enforcement point for bound
      // links, so a re-signed event attachment cannot be pointed at another
      // workspace's artifact by grafting its id into a readable row.
      artifact = await artifactStore.read(artifactId, {
        ...(validation.binding ? { binding: validation.binding } : {}),
      });
    } catch (error) {
      throw routeFailure(c, c.json(
        { success: false, error: "File storage temporarily unavailable" },
        503
      ), redactedFailure(error), "Artifact storage unavailable during download");
    }
    if (!artifact) {
      return c.json({ success: false, error: "File not found" }, 404);
    }

    logger.info(
      `Serving artifact ${artifactId} (${artifact.metadata.filename})`
    );

    c.header("Content-Type", artifact.metadata.contentType);
    c.header("Content-Length", artifact.metadata.size.toString());
    // `filename` is operator-/worker-supplied and survives only
    // `path.basename()` in the store, so it may still contain quotes,
    // backslashes, CR/LF, or non-ASCII. Quote it as a quoted-string per
    // RFC 6266 + emit a UTF-8 `filename*` so non-ASCII names render correctly
    // without letting a `"` break out and inject another header.
    const rawName = artifact.metadata.filename;
    // Headers.set requires a byte string. Only the encoded filename* carries Unicode.
    const fallbackName = rawName.replace(/(?:[^\x20-\x7E]|["\\])+/g, "_") || "download";
    const utf8Name = encodeURIComponent(rawName).replace(
      /['()*]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
    );
    c.header(
      "Content-Disposition",
      `attachment; filename="${fallbackName}"; filename*=UTF-8''${utf8Name}`
    );
    c.header("Cache-Control", "private, max-age=60");

    return new Response(artifact.bytes, {
      headers: c.res.headers,
    });
  });

  return router;
}
