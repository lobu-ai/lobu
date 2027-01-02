import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  ARTIFACT_EXPIRY_DIRNAME,
  ARTIFACT_METADATA_FILENAME,
  ARTIFACT_METADATA_MAX_BYTES,
  ARTIFACT_PAYLOAD_FILENAME,
  type ArtifactBackend,
  expiryMarkerName,
  storageFailure,
} from "./artifact-backend";

const ARTIFACT_TRASH_DIRNAME = ".trash";

function isMissingOrUnsafe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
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

/** Artifacts in a local directory: one machine's disk, or a volume all replicas mount. */
export class DiskArtifactBackend implements ArtifactBackend {
  constructor(private readonly baseDir: string) {}

  private artifactDir(artifactId: string): string {
    return path.join(this.baseDir, artifactId);
  }

  private artifactFilePath(artifactId: string): string {
    return path.join(this.artifactDir(artifactId), ARTIFACT_PAYLOAD_FILENAME);
  }

  private metadataPath(artifactId: string): string {
    return path.join(this.artifactDir(artifactId), ARTIFACT_METADATA_FILENAME);
  }

  async open(artifactId: string): ReturnType<ArtifactBackend["open"]> {
    let dirStat: Stats;
    try {
      dirStat = await fs.lstat(this.artifactDir(artifactId));
    } catch (error) {
      if (isMissingOrUnsafe(error)) return null;
      throw storageFailure("read", error);
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
    const metadata = await readBoundedRegularFile(
      this.metadataPath(artifactId),
      ARTIFACT_METADATA_MAX_BYTES,
    );
    if (!metadata || !(await this.directoryIsUnchanged(artifactId, dirStat))) {
      return null;
    }
    return {
      metadata,
      readContent: async (maxBytes) => {
        const bytes = await readBoundedRegularFile(
          this.artifactFilePath(artifactId),
          maxBytes,
        );
        return bytes && (await this.directoryIsUnchanged(artifactId, dirStat))
          ? bytes
          : null;
      },
    };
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

  async write({
    artifactId,
    content,
    metadata,
    expiresAt,
  }: Parameters<ArtifactBackend["write"]>[0]): Promise<void> {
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
      await writeDurableFile(this.artifactFilePath(artifactId), content);
      await writeDurableFile(this.metadataPath(artifactId), metadata);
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
  }

  async remove(artifactId: string): Promise<void> {
    await this.quarantineAndDelete(artifactId);
  }

  async listExpiryMarkers(): Promise<string[]> {
    try {
      return await fs.readdir(this.expiryDir());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async removeExpiryMarker(marker: string): Promise<void> {
    await fs.rm(path.join(this.expiryDir(), marker), { force: true });
  }
}
