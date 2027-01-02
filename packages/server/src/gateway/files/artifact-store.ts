import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { decrypt, encrypt } from "@lobu/core";
import type { EventFileReader } from "../../authz/event-files";
import { BROWSER_REDACTED_MARKER } from "../../utils/browser-ingestion-sanitizer";
import baseLogger from "../../utils/logger";

const logger = baseLogger.child({ module: "artifact-store" });

const DEFAULT_ARTIFACTS_DIR = path.join(os.tmpdir(), "lobu-artifacts");
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
/** A copy of a file that still lives in its source is kept as long as its link. */
export const SOURCE_COPY_RETAIN_MS = DEFAULT_TTL_MS;
// Keep payload bytes separate from reserved metadata regardless of filename.
const ARTIFACT_PAYLOAD_FILENAME = "content";
const ARTIFACT_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ARTIFACT_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ARTIFACT_METADATA_MAX_BYTES = 16 * 1024;
export const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const ARTIFACT_TRASH_DIRNAME = ".trash";
const ARTIFACT_EXPIRY_DIRNAME = ".expiring";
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

export class ArtifactStorageError extends Error {
  readonly code = "ARTIFACT_STORAGE_UNAVAILABLE";

  constructor(operation: string, cause: unknown) {
    super(
      `Artifact storage ${operation} failed; operator intervention is required`,
      { cause },
    );
    this.name = "ArtifactStorageError";
  }
}

function storageFailure(operation: string, cause: unknown): ArtifactStorageError {
  if (cause instanceof ArtifactStorageError) return cause;
  logger.error(
    {
      operation,
      code:
        cause && typeof cause === "object" && "code" in cause
          ? String(cause.code)
          : undefined,
    },
    "Artifact storage operation failed",
  );
  return new ArtifactStorageError(operation, cause);
}

function isMissingOrUnsafe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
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

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    return buffer;
  } catch (error) {
    if (isMissingOrUnsafe(error)) return null;
    throw storageFailure("read", error);
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function writeDurableFile(
  filePath: string,
  contents: string | Buffer,
): Promise<void> {
  const handle = await fs.open(filePath, "wx", 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * fsync a directory so the entries created inside it survive a crash.
 *
 * Syncing a file only promises its CONTENTS are on disk; the link that makes it
 * findable lives in the parent directory and is durable only once that
 * directory is itself synced. Without this an unclean shutdown can leave an
 * artifact dir holding `metadata.json` but not `content`, or leave the artifact
 * dir missing entirely while both files are on the platters — exactly the
 * half-written states `read()`'s checksum and metadata checks then report as a
 * corrupt artifact.
 */
async function syncDirectoryEntry(dirPath: string): Promise<void> {
  const handle = await fs.open(dirPath, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * An expiring artifact's marker is named `<expiresAt>-<artifactId>`, so the
 * sweep can tell which artifacts are due from a directory listing alone.
 */
function expiryMarkerName(expiresAt: number, artifactId: string): string {
  return `${expiresAt}-${artifactId}`;
}

function parseExpiryMarkerName(
  name: string,
): { expiresAt: number; artifactId: string } | null {
  const separator = name.indexOf("-");
  if (separator <= 0) return null;
  const expiresAt = Number(name.slice(0, separator));
  const artifactId = name.slice(separator + 1);
  if (!Number.isSafeInteger(expiresAt) || !ARTIFACT_ID_PATTERN.test(artifactId)) {
    return null;
  }
  return name === expiryMarkerName(expiresAt, artifactId)
    ? { expiresAt, artifactId }
    : null;
}

function resolveArtifactsDir(baseDir: string | undefined): string {
  const configured = baseDir?.trim() || process.env.LOBU_ARTIFACTS_DIR?.trim();
  if (configured) return configured;
  if (process.env.ENVIRONMENT === "production") {
    throw new Error(
      "Production artifact storage requires LOBU_ARTIFACTS_DIR on a durable mounted filesystem",
    );
  }
  return DEFAULT_ARTIFACTS_DIR;
}

export class ArtifactStore {
  private readonly baseDir: string;
  /** False in the default directory, which every local server on a machine shares. */
  readonly ownsDirectory: boolean;

  constructor(
    baseDir?: string,
    private readonly defaultTtlMs = DEFAULT_TTL_MS,
  ) {
    this.baseDir = resolveArtifactsDir(baseDir);
    this.ownsDirectory = this.baseDir !== DEFAULT_ARTIFACTS_DIR;
  }

  private artifactDir(artifactId: string): string {
    return path.join(this.baseDir, artifactId);
  }

  private artifactFilePath(artifactId: string): string {
    return path.join(this.artifactDir(artifactId), ARTIFACT_PAYLOAD_FILENAME);
  }

  private metadataPath(artifactId: string): string {
    return path.join(this.artifactDir(artifactId), "metadata.json");
  }

  private async readMetadataRecord(
    artifactId: string,
  ): Promise<{ metadata: StoredArtifactMetadata; dirStat: Stats } | null> {
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) return null;
    let dirStat: Stats;
    try {
      dirStat = await fs.lstat(this.artifactDir(artifactId));
    } catch (error) {
      if (isMissingOrUnsafe(error)) return null;
      throw storageFailure("read", error);
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
    const raw = await readBoundedRegularFile(
      this.metadataPath(artifactId),
      ARTIFACT_METADATA_MAX_BYTES,
    );
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw.toString("utf8")) as unknown;
      if (!isStoredArtifactMetadata(parsed, artifactId)) return null;
      // Expired reads as missing even before the sweep has removed it.
      if (parsed.expiresAt !== undefined && Date.now() >= parsed.expiresAt) {
        return null;
      }
      return { metadata: parsed, dirStat };
    } catch {
      return null;
    }
  }

  private async directoryIsUnchanged(
    artifactId: string,
    initial: Stats,
  ): Promise<boolean> {
    try {
      const final = await fs.lstat(this.artifactDir(artifactId));
      return (
        final.isDirectory() &&
        !final.isSymbolicLink() &&
        final.dev === initial.dev &&
        final.ino === initial.ino
      );
    } catch (error) {
      if (isMissingOrUnsafe(error)) return false;
      throw storageFailure("read", error);
    }
  }

  /**
   * Inside `baseDir` so the quarantine rename stays on one filesystem — the
   * configured directory is the PVC mount root, and a sibling would land on
   * the pod's ephemeral layer and fail with EXDEV. The name cannot collide
   * with an artifact directory because those are always UUIDs.
   */
  private trashDir(): string {
    return path.join(this.baseDir, ARTIFACT_TRASH_DIRNAME);
  }

  /** Same placement rule as {@link trashDir}; never a UUID, so never an artifact. */
  private expiryDir(): string {
    return path.join(this.baseDir, ARTIFACT_EXPIRY_DIRNAME);
  }

  private async drainTrash(): Promise<void> {
    try {
      const trashDir = this.trashDir();
      await fs.mkdir(trashDir, { recursive: true, mode: 0o700 });
      for (const stale of await fs.readdir(trashDir)) {
        await fs.rm(path.join(trashDir, stale), {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 10,
        });
      }
    } catch (error) {
      throw storageFailure("cleanup", error);
    }
  }

  /**
   * Delete by rename-then-remove so a concurrent reader either sees the whole
   * artifact or nothing — never a directory losing its files underneath it.
   * The quarantined copy is removed immediately; one only lingers when that
   * removal fails. Every later publish drains earlier leftovers first and
   * fails closed if that is still impossible; the retained PVC has no other
   * process that can safely infer which directories are uncommitted.
   */
  private async quarantineAndDelete(artifactId: string): Promise<void> {
    const trashDir = this.trashDir();
    await fs.mkdir(trashDir, { recursive: true, mode: 0o700 });
    const source = this.artifactDir(artifactId);
    const quarantined = path.join(trashDir, `${artifactId}-${randomUUID()}`);
    try {
      await fs.rename(source, quarantined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        await this.drainTrash();
        return;
      }
      throw storageFailure("quarantine", error);
    }
    await this.drainTrash();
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

    const dir = this.artifactDir(artifactId);
    let ownsDir = false;
    try {
      // Also creates `baseDir` itself, which the non-recursive mkdir below
      // relies on: a first publish onto an empty mount must not ENOENT.
      await this.drainTrash();
      if (expiresAt !== undefined) {
        // Marker first: a crash after the artifact lands must still leave the
        // sweep a way to find it. A marker without its artifact is harmless.
        const expiryDir = this.expiryDir();
        await fs.mkdir(expiryDir, { recursive: true, mode: 0o700 });
        await writeDurableFile(
          path.join(expiryDir, expiryMarkerName(expiresAt, artifactId)),
          "",
        );
        await syncDirectoryEntry(expiryDir);
      }
      // Exclusive: a collision on a freshly minted UUID means the directory is
      // not ours, so never adopt it.
      await fs.mkdir(dir, { recursive: false, mode: 0o700 });
      ownsDir = true;
      await writeDurableFile(this.artifactFilePath(artifactId), params.buffer);
      await writeDurableFile(
        this.metadataPath(artifactId),
        JSON.stringify(metadata, null, 2),
      );
      // Both files, then the directory that links them, then the directory that
      // links THAT — a publish that returns has survived power loss end to end.
      await syncDirectoryEntry(dir);
      await syncDirectoryEntry(this.baseDir);
    } catch (error) {
      if (ownsDir) {
        try {
          await this.quarantineAndDelete(artifactId);
        } catch (cleanupError) {
          // Message stays path-free like every other surface here: the causes
          // carry the detail, and the filesystem layout is not for callers.
          throw storageFailure(
            "publication",
            new AggregateError(
              [error, cleanupError],
              "Partial artifact directory could not be quarantined",
            ),
          );
        }
      }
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
    const record = await this.readMetadataRecord(artifactId);
    if (!record) return null;
    const { metadata, dirStat } = record;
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
    const bytes = await readBoundedRegularFile(
      this.artifactFilePath(artifactId),
      maxBytes,
    );
    if (
      !bytes ||
      bytes.length !== metadata.size ||
      sha256(bytes) !== metadata.sha256
    ) {
      logger.warn(`Artifact ${artifactId} failed size/checksum verification`);
      return null;
    }
    if (!(await this.directoryIsUnchanged(artifactId, dirStat))) return null;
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
    const record = await this.readMetadataRecord(artifactId);
    if (!record) return null;
    if (options?.binding && record.metadata.binding !== options.binding) {
      return null;
    }
    if (!(await this.directoryIsUnchanged(artifactId, record.dirStat))) {
      return null;
    }
    return record.metadata;
  }

  async delete(artifactId: string): Promise<void> {
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) return;
    try {
      await this.quarantineAndDelete(artifactId);
    } catch (error) {
      throw storageFailure("cleanup", error);
    }
    logger.info(`Deleted artifact ${artifactId}`);
  }

  /**
   * Delete every artifact whose retention has run out. Safe to run from
   * several servers at once: deletion is rename-then-remove and tolerates a
   * concurrent loser, and a marker is removed only after its artifact is gone.
   */
  async sweepExpired(now = Date.now()): Promise<{ deleted: number }> {
    const expiryDir = this.expiryDir();
    let markers: string[];
    try {
      markers = await fs.readdir(expiryDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { deleted: 0 };
      throw storageFailure("cleanup", error);
    }
    let deleted = 0;
    for (const marker of markers) {
      const parsed = parseExpiryMarkerName(marker);
      if (!parsed || parsed.expiresAt > now) continue;
      try {
        await this.quarantineAndDelete(parsed.artifactId);
        await fs.rm(path.join(expiryDir, marker), { force: true });
      } catch (error) {
        throw storageFailure("cleanup", error);
      }
      deleted += 1;
    }
    if (deleted > 0) logger.info(`Deleted ${deleted} expired artifacts`);
    return { deleted };
  }

  /**
   * Delete the files runs returned before `before`, except those of the runs
   * `findRuns` still finds. Only a run's own readers can open its files, so
   * without the run nobody can. As safe to run concurrently as {@link sweepExpired}.
   */
  async sweepRunFiles(
    before: number,
    findRuns: (runIds: number[]) => Promise<Set<number>>,
  ): Promise<{ deleted: number }> {
    let names: string[];
    try {
      names = await fs.readdir(this.baseDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { deleted: 0 };
      throw storageFailure("cleanup", error);
    }
    const runs = new Map<string, number>();
    for (const name of names) {
      const metadata = (await this.readMetadataRecord(name))?.metadata;
      const runId = parseRunArtifactBinding(metadata?.binding);
      if (!metadata || runId === undefined || metadata.createdAt >= before) continue;
      runs.set(metadata.artifactId, runId);
    }
    if (runs.size === 0) return { deleted: 0 };
    const found = await findRuns([...new Set(runs.values())]);
    let deleted = 0;
    for (const [artifactId, runId] of runs) {
      if (found.has(runId)) continue;
      try {
        await this.quarantineAndDelete(artifactId);
      } catch (error) {
        throw storageFailure("cleanup", error);
      }
      deleted += 1;
    }
    if (deleted > 0) logger.info(`Deleted ${deleted} files of deleted runs`);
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
