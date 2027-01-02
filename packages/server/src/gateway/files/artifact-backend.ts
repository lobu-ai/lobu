import baseLogger from "../../utils/logger";

const logger = baseLogger.child({ module: "artifact-store" });

export const ARTIFACT_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Payload bytes stay apart from the reserved metadata whatever the filename is. */
export const ARTIFACT_PAYLOAD_FILENAME = "content";
export const ARTIFACT_METADATA_FILENAME = "metadata.json";
export const ARTIFACT_METADATA_MAX_BYTES = 16 * 1024;
export const ARTIFACT_EXPIRY_DIRNAME = ".expiring";

/**
 * Where artifact bytes live. Every backend keeps the same names, so moving
 * between them is a plain copy: `<id>/content`, `<id>/metadata.json`, and
 * `.expiring/<dueAt>-<id>` for an artifact the sweep has to look at.
 */
export interface ArtifactBackend {
  /** Null when the artifact is missing or was never completely published. */
  open(artifactId: string): Promise<{
    metadata: Buffer;
    /** Null when the payload is gone or larger than `maxBytes`. */
    readContent(maxBytes: number): Promise<Buffer | null>;
  } | null>;
  /**
   * All or nothing for readers; removes what it wrote when it fails. Refuses an
   * id that is already stored, and leaves that artifact alone.
   */
  write(artifact: {
    artifactId: string;
    content: Buffer;
    metadata: string;
    expiresAt?: number;
  }): Promise<void>;
  /** Removing a missing artifact succeeds. */
  remove(artifactId: string): Promise<void>;
  listExpiryMarkers(): Promise<string[]>;
  removeExpiryMarker(marker: string): Promise<void>;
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

export function storageFailure(operation: string, cause: unknown): ArtifactStorageError {
  if (cause instanceof ArtifactStorageError) return cause;
  logger.error(
    {
      operation,
      code:
        cause && typeof cause === "object" && "code" in cause
          ? String(cause.code)
          : // S3 errors carry their code as the name, such as AccessDenied.
            cause instanceof Error
            ? cause.name
            : undefined,
    },
    "Artifact storage operation failed",
  );
  return new ArtifactStorageError(operation, cause);
}

/**
 * A marker is named `<dueAt>-<artifactId>`, so the sweep can tell from a listing
 * alone which artifacts to look at: one that expires then, or one whose publish
 * or delete must have ended by then.
 */
export function expiryMarkerName(dueAt: number, artifactId: string): string {
  return `${dueAt}-${artifactId}`;
}

export function parseExpiryMarkerName(
  name: string,
): { dueAt: number; artifactId: string } | null {
  const separator = name.indexOf("-");
  if (separator <= 0) return null;
  const dueAt = Number(name.slice(0, separator));
  const artifactId = name.slice(separator + 1);
  if (!Number.isSafeInteger(dueAt) || !ARTIFACT_ID_PATTERN.test(artifactId)) {
    return null;
  }
  return name === expiryMarkerName(dueAt, artifactId)
    ? { dueAt, artifactId }
    : null;
}
