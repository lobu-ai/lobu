import { createHash, randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { decrypt, encrypt } from "@lobu/core";
import type { EventFileReader } from "../../authz/event-files";
import { BROWSER_REDACTED_MARKER } from "../../utils/browser-ingestion-sanitizer";
import baseLogger from "../../utils/logger";
import {
  ARTIFACT_ID_PATTERN,
  type ArtifactBackend,
  parseExpiryMarkerName,
  storageFailure,
} from "./artifact-backend";
import { bucketArtifactBackendFromEnv } from "./artifact-bucket";
import { DiskArtifactBackend } from "./artifact-disk";

export { ArtifactStorageError } from "./artifact-backend";

const logger = baseLogger.child({ module: "artifact-store" });

const DEFAULT_ARTIFACTS_DIR = path.join(os.tmpdir(), "lobu-artifacts");
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
/** A copy of a file that still lives in its source is kept as long as its link. */
export const SOURCE_COPY_RETAIN_MS = DEFAULT_TTL_MS;
const ARTIFACT_SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_TOKEN_MAX_CHARS = 4096;

export interface StoredArtifactMetadata {
  artifactId: string;
  filename: string;
  contentType: string;
  size: number;
  createdAt: number;
  sha256: string;
  /** Immutable Lobu resource identity allowed to read this artifact internally. */
  binding?: string;
  /** Epoch ms after which the artifact reads as missing and the sweep deletes it. */
  expiresAt?: number;
}

interface PublishArtifactResult {
  artifactId: string;
  filename: string;
  size: number;
  contentType: string;
  downloadUrl: string;
  /**
   * Content hash of the stored bytes. `artifactId` is per-publication, so this
   * is the only field a caller can use to ask "are these the same bytes?"
   * across two publications of the same source attachment.
   */
  sha256: string;
}

function sanitizeFilename(filename: string): string {
  const safe = path.basename(filename).trim();
  return safe || "download";
}

export function runArtifactBinding(runId: number): string {
  return `run:${runId}`;
}

/** Decode only canonical run bindings; artifact metadata alone grants no access. */
export function parseRunArtifactBinding(binding: string | undefined): number | undefined {
  if (!binding?.startsWith('run:')) return undefined;
  const runId = Number(binding.slice(4));
  return Number.isSafeInteger(runId) && runId > 0 && binding === runArtifactBinding(runId)
    ? runId : undefined;
}

export function eventArtifactBinding(params: {
  organizationId: string;
  connectionId?: number | null;
  feedId?: number | null;
  originId: string;
}): string {
  const sourceScope =
    params.connectionId != null
      ? `connection:${params.connectionId}`
      : params.feedId != null
        ? `feed:${params.feedId}`
        : "unscoped";
  return `event:${params.organizationId}:${sourceScope}:${params.originId}`;
}

/** The event a file was stored with, as {@link eventArtifactBinding} wrote it. */
export function parseEventArtifactBinding(binding: string | undefined): {
  organizationId: string;
  connectionId: number | null;
  feedId: number | null;
  originId: string;
} | undefined {
  const match = binding?.match(/^event:([^:]+):(?:(connection|feed):(\d+)|unscoped):(.+)$/s);
  if (!match) return undefined;
  const [, organizationId, scope, id, originId] = match;
  return {
    organizationId: organizationId!,
    connectionId: scope === "connection" ? Number(id) : null,
    feedId: scope === "feed" ? Number(id) : null,
    originId: originId!,
  };
}

interface DownloadTokenPayload {
  artifactId?: string;
  exp?: number;
  reader?: EventFileReader;
}

/** What a download token says, even an expired one; undefined when this deployment did not make it. */
function openDownloadToken(token: string): DownloadTokenPayload | undefined {
  if (token.length === 0 || token.length > DOWNLOAD_TOKEN_MAX_CHARS) return undefined;
  try {
    return JSON.parse(decrypt(token)) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The file an attachment names, when it is one of ours: an `artifact_id` with
 * no link, or with one this deployment made for it. The token decides, not the
 * address: ours may have changed, and another site can use the same path. A
 * blanked token opens nothing anywhere, so it counts as no link.
 * `url` is where the file came from, never a link to our copy.
 */
export function ownFileId(attachment: unknown): string | undefined {
  const { artifact_id: id, download_url: link } = (attachment ?? {}) as { artifact_id?: unknown; download_url?: unknown };
  if (typeof id !== "string" || !ARTIFACT_ID_PATTERN.test(id)) return undefined;
  if (link == null) return id;
  try {
    const { pathname, searchParams } = new URL(String(link));
    const token = searchParams.get("token") ?? "";
    return pathname.endsWith(`/api/v1/files/${id}`)
      && (token === BROWSER_REDACTED_MARKER || openDownloadToken(token)?.artifactId === id) ? id : undefined;
  } catch {
    return undefined;
  }
}

const FILE_LINK = /(\/api\/v1\/files\/([0-9a-f-]{36}))\?token=([0-9a-f]+(?:(?::|%3a)[0-9a-f]+){2})/gi;

/**
 * Serialized JSON with the token of each link this deployment made replaced by
 * a line break, so it names the same file every time. JSON never holds a raw
 * line break, so no other text can look the same.
 */
export function withoutFileLinkTokens(json: string): string {
  return json.replace(FILE_LINK, (link: string, path: string, id: string, token: string) =>
    openDownloadToken(token.replace(/%3a/gi, ":"))?.artifactId === id ? `${path}?token=\n` : link);
}

/** Attachments as an event keeps them: which file it is, never a link to it. */
export function withoutFileLinks<T>(attachments: T[]): T[] {
  return attachments.map((attachment) => {
    if (!ownFileId(attachment)) return attachment;
    const { download_url: _link, ...stored } = attachment as { download_url?: unknown };
    return stored as T;
  });
}

function normalizeBaseUrl(publicGatewayUrl: string): string {
  const trimmed = publicGatewayUrl.trim();
  if (!trimmed) {
    return "http://localhost:8080";
  }
  return trimmed.replace(/\/$/, "");
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function isStoredArtifactMetadata(
  value: unknown,
  artifactId: string,
): value is StoredArtifactMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const metadata = value as Record<string, unknown>;
  return (
    metadata.artifactId === artifactId &&
    typeof metadata.filename === "string" &&
    metadata.filename.length > 0 &&
    metadata.filename.length <= 1024 &&
    typeof metadata.contentType === "string" &&
    metadata.contentType.length > 0 &&
    metadata.contentType.length <= 512 &&
    typeof metadata.size === "number" &&
    Number.isSafeInteger(metadata.size) &&
    metadata.size >= 0 &&
    typeof metadata.createdAt === "number" &&
    Number.isFinite(metadata.createdAt) &&
    typeof metadata.sha256 === "string" &&
    ARTIFACT_SHA256_PATTERN.test(metadata.sha256) &&
    (metadata.binding === undefined ||
      (typeof metadata.binding === "string" && metadata.binding.length <= 2048)) &&
    (metadata.expiresAt === undefined ||
      (typeof metadata.expiresAt === "number" &&
        Number.isSafeInteger(metadata.expiresAt)))
  );
}

function resolveArtifactsDir(baseDir: string | undefined): string {
  const configured = baseDir?.trim() || process.env.LOBU_ARTIFACTS_DIR?.trim();
  if (configured) return configured;
  if (process.env.ENVIRONMENT === "production") {
    throw new Error(
      "Production artifact storage requires LOBU_ARTIFACTS_S3_BUCKET, or LOBU_ARTIFACTS_DIR on a durable mounted filesystem",
    );
  }
  return DEFAULT_ARTIFACTS_DIR;
}

export class ArtifactStore {
  private readonly backend: ArtifactBackend;

  /** Without `baseDir`, the environment decides: a bucket when it names one, else a directory. */
  constructor(
    baseDir?: string,
    private readonly defaultTtlMs = DEFAULT_TTL_MS,
  ) {
    this.backend =
      (baseDir ? undefined : bucketArtifactBackendFromEnv(process.env)) ??
      new DiskArtifactBackend(resolveArtifactsDir(baseDir));
  }

  private async openVerified(artifactId: string, now = Date.now()): Promise<{
    metadata: StoredArtifactMetadata;
    readContent: (maxBytes: number) => Promise<Buffer | null>;
  } | null> {
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) return null;
    const stored = await this.backend.open(artifactId);
    if (!stored) return null;
    try {
      const parsed = JSON.parse(stored.metadata.toString("utf8")) as unknown;
      if (!isStoredArtifactMetadata(parsed, artifactId)) return null;
      // Expired reads as missing even before the sweep has removed it.
      if (parsed.expiresAt !== undefined && now >= parsed.expiresAt) {
        return null;
      }
      return { metadata: parsed, readContent: stored.readContent };
    } catch {
      return null;
    }
  }

  async publish(params: {
    /** A server-generated UUID reserved while preparing an operation input. */
    artifactId?: string;
    buffer: Buffer;
    filename: string;
    contentType?: string;
    publicGatewayUrl: string;
    ttlMs?: number;
    binding?: string;
    /**
     * Keep the artifact only this long, then delete it. Its download link
     * lasts exactly as long. Absent: the artifact is kept.
     */
    retainMs?: number;
  }): Promise<PublishArtifactResult> {
    if (params.buffer.length > MAX_ARTIFACT_BYTES) {
      throw new RangeError(
        `Artifact exceeds the ${MAX_ARTIFACT_BYTES}-byte storage limit`,
      );
    }
    const artifactId = params.artifactId ?? randomUUID();
    const filename = sanitizeFilename(params.filename);
    const contentType = params.contentType || "application/octet-stream";
    const createdAt = Date.now();
    const checksum = sha256(params.buffer);
    const expiresAt =
      params.retainMs === undefined ? undefined : createdAt + params.retainMs;
    const ttlMs = params.retainMs ?? params.ttlMs;
    const metadata: StoredArtifactMetadata = {
      artifactId,
      filename,
      contentType,
      size: params.buffer.length,
      createdAt,
      sha256: checksum,
      ...(params.binding ? { binding: params.binding } : {}),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };

    try {
      await this.backend.write({
        artifactId,
        content: params.buffer,
        metadata: JSON.stringify(metadata, null, 2),
        expiresAt,
      });
    } catch (error) {
      throw storageFailure("publication", error);
    }

    logger.info(
      `Published artifact ${artifactId} (${filename}, ${params.buffer.length} bytes)`,
    );

    return {
      artifactId,
      filename,
      size: params.buffer.length,
      contentType,
      downloadUrl: this.buildDownloadUrl(
        normalizeBaseUrl(params.publicGatewayUrl),
        artifactId,
        ttlMs,
      ),
      sha256: checksum,
    };
  }

  async read(
    artifactId: string,
    options?: { binding?: string; maxBytes?: number },
  ): Promise<{ metadata: StoredArtifactMetadata; bytes: Buffer } | null> {
    const stored = await this.openVerified(artifactId);
    if (!stored) return null;
    const { metadata } = stored;
    if (options?.binding && metadata.binding !== options.binding) {
      return null;
    }
    const maxBytes = options?.maxBytes ?? MAX_ARTIFACT_BYTES;
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      metadata.size > maxBytes
    ) {
      return null;
    }
    const bytes = await stored.readContent(maxBytes);
    if (
      !bytes ||
      bytes.length !== metadata.size ||
      sha256(bytes) !== metadata.sha256
    ) {
      logger.warn(`Artifact ${artifactId} failed size/checksum verification`);
      return null;
    }
    return { metadata, bytes };
  }

  /**
   * Validated metadata without loading the payload. Lets a caller tell
   * "too large to inline" apart from "absent", which a bounded `read` alone
   * reports identically.
   */
  async inspect(
    artifactId: string,
    options?: { binding?: string },
  ): Promise<StoredArtifactMetadata | null> {
    const stored = await this.openVerified(artifactId);
    if (!stored) return null;
    if (options?.binding && stored.metadata.binding !== options.binding) {
      return null;
    }
    return stored.metadata;
  }

  async delete(artifactId: string): Promise<void> {
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) return;
    try {
      await this.backend.remove(artifactId);
    } catch (error) {
      throw storageFailure("cleanup", error);
    }
    logger.info(`Deleted artifact ${artifactId}`);
  }

  /**
   * Delete every artifact whose retention has run out, and what an interrupted
   * publish or delete left. A marker alone condemns nothing: an artifact that is
   * still valid stays. Safe to run from several servers at once: removal
   * tolerates a concurrent loser, and a marker is removed only after its
   * artifact is gone.
   */
  async sweepExpired(now = Date.now()): Promise<{ deleted: number }> {
    let deleted = 0;
    try {
      for (const marker of await this.backend.listExpiryMarkers()) {
        const parsed = parseExpiryMarkerName(marker);
        if (!parsed || parsed.dueAt > now) continue;
        if (!(await this.openVerified(parsed.artifactId, now))) {
          await this.backend.remove(parsed.artifactId);
          deleted += 1;
        }
        await this.backend.removeExpiryMarker(marker);
      }
    } catch (error) {
      throw storageFailure("cleanup", error);
    }
    if (deleted > 0) logger.info(`Deleted ${deleted} expired or incomplete artifacts`);
    return { deleted };
  }

  /**
   * `reader` names the caller a link to an event's file was made for. The
   * download route decides from the file's own binding whether one is needed
   * and whether they may still read that event, so making a link touches no
   * storage and grants nothing by itself.
   */
  createDownloadToken(
    artifactId: string,
    ttlMs = this.defaultTtlMs,
    reader?: EventFileReader,
  ): string {
    return encrypt(
      JSON.stringify({
        artifactId,
        exp: Date.now() + ttlMs,
        ...(reader ? { reader } : {}),
      }),
    );
  }

  validateDownloadToken(
    token: string,
    artifactId: string,
  ): {
    valid: boolean;
    error?: string;
    reader?: EventFileReader;
  } {
    const payload = ARTIFACT_ID_PATTERN.test(artifactId) ? openDownloadToken(token) : undefined;
    if (!payload) return { valid: false, error: "malformed" };
    if (payload.artifactId !== artifactId) {
      return { valid: false, error: "artifact_mismatch" };
    }
    if (!payload.exp || Date.now() > payload.exp) {
      return { valid: false, error: "expired" };
    }
    return { valid: true, ...(payload.reader ? { reader: payload.reader } : {}) };
  }

  buildDownloadUrl(
    publicGatewayUrl: string,
    artifactId: string,
    ttlMs = this.defaultTtlMs,
    reader?: EventFileReader,
  ): string {
    const baseUrl = normalizeBaseUrl(publicGatewayUrl);
    // Concatenate onto the base rather than `new URL("/api/v1/...", baseUrl)`:
    // a leading-slash path is absolute from the origin root, which silently
    // drops a base path prefix (e.g. the embedded/local gateway is mounted
    // under `/lobu`, so the worker must fetch `/lobu/api/v1/files/...`).
    const url = new URL(
      `${baseUrl}/api/v1/files/${encodeURIComponent(artifactId)}`,
    );
    url.searchParams.set(
      "token",
      this.createDownloadToken(artifactId, ttlMs, reader),
    );
    return url.toString();
  }
}
