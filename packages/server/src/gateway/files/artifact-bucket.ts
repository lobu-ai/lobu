import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  ARTIFACT_EXPIRY_DIRNAME,
  ARTIFACT_METADATA_FILENAME,
  ARTIFACT_METADATA_MAX_BYTES,
  ARTIFACT_PAYLOAD_FILENAME,
  type ArtifactBackend,
  expiryMarkerName,
  storageFailure,
} from "./artifact-backend";

/** Long after any publish or delete has ended, the sweep checks what it left. */
const SETTLED_AFTER_MS = 60 * 60 * 1000;

/**
 * Artifacts in an S3-compatible bucket, shared by every replica.
 *
 * Objects cannot be renamed or written together, so `metadata.json` is the
 * commit marker: written last and deleted first, and an artifact without it
 * does not exist. A publish or delete that stops halfway can leave a payload
 * nobody can see. Each one therefore first puts an expiry marker, and the sweep
 * removes whatever that marker names and is not a complete artifact.
 */
class BucketArtifactBackend implements ArtifactBackend {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  private async get(key: string, maxBytes: number): Promise<Buffer | null> {
    try {
      const { Body, ContentLength } = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (!Body) return null;
      if (ContentLength === undefined || ContentLength > maxBytes) {
        // Close the connection instead of downloading what will be refused.
        (Body as unknown as NodeJS.ReadableStream & { destroy(): void }).destroy();
        return null;
      }
      return Buffer.from(await Body.transformToByteArray());
    } catch (error) {
      // Only the missing object: a missing bucket is a broken deployment.
      if (error instanceof Error && error.name === "NoSuchKey") return null;
      throw storageFailure("read", error);
    }
  }

  private async put(
    key: string,
    body: Buffer | string,
    condition?: { IfNoneMatch: "*" },
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ...condition }),
    );
  }

  private async putMarker(
    artifactId: string,
    dueAt = Date.now() + SETTLED_AFTER_MS,
  ): Promise<string> {
    const marker = expiryMarkerName(dueAt, artifactId);
    await this.put(`${ARTIFACT_EXPIRY_DIRNAME}/${marker}`, "");
    return marker;
  }

  private async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  async open(artifactId: string): ReturnType<ArtifactBackend["open"]> {
    const metadata = await this.get(
      `${artifactId}/${ARTIFACT_METADATA_FILENAME}`,
      ARTIFACT_METADATA_MAX_BYTES,
    );
    return metadata && {
      metadata,
      readContent: (maxBytes) =>
        this.get(`${artifactId}/${ARTIFACT_PAYLOAD_FILENAME}`, maxBytes),
    };
  }

  async write({
    artifactId,
    content,
    metadata,
    expiresAt,
  }: Parameters<ArtifactBackend["write"]>[0]): Promise<void> {
    await this.putMarker(artifactId, expiresAt);
    // Claims the id. When this fails the payload there may be someone else's,
    // so it is not ours to remove.
    await this.put(`${artifactId}/${ARTIFACT_PAYLOAD_FILENAME}`, content, {
      IfNoneMatch: "*",
    });
    try {
      await this.put(`${artifactId}/${ARTIFACT_METADATA_FILENAME}`, metadata);
    } catch (error) {
      // The metadata may have landed although the request failed.
      try {
        await this.remove(artifactId);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Partial artifact could not be removed",
        );
      }
      throw error;
    }
  }

  async remove(artifactId: string): Promise<void> {
    const marker = await this.putMarker(artifactId);
    await this.deleteObject(`${artifactId}/${ARTIFACT_METADATA_FILENAME}`);
    await this.deleteObject(`${artifactId}/${ARTIFACT_PAYLOAD_FILENAME}`);
    await this.removeExpiryMarker(marker);
  }

  async listExpiryMarkers(): Promise<string[]> {
    const prefix = `${ARTIFACT_EXPIRY_DIRNAME}/`;
    const markers: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const { Key } of page.Contents ?? []) {
        if (Key) markers.push(Key.slice(prefix.length));
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return markers;
  }

  async removeExpiryMarker(marker: string): Promise<void> {
    await this.deleteObject(`${ARTIFACT_EXPIRY_DIRNAME}/${marker}`);
  }
}

/**
 * The bucket `LOBU_ARTIFACTS_S3_BUCKET` names, or undefined without one.
 * `LOBU_ARTIFACTS_S3_ENDPOINT` selects a provider other than AWS. Without the
 * key pair, the AWS SDK finds credentials its usual way (an instance role).
 */
export function bucketArtifactBackendFromEnv(
  env: NodeJS.ProcessEnv,
): ArtifactBackend | undefined {
  const setting = (name: string) =>
    env[`LOBU_ARTIFACTS_S3_${name}`]?.trim() || undefined;
  const bucket = setting("BUCKET");
  if (!bucket) return undefined;
  const endpoint = setting("ENDPOINT");
  const accessKeyId = setting("ACCESS_KEY_ID");
  const secretAccessKey = setting("SECRET_ACCESS_KEY");
  if (!accessKeyId !== !secretAccessKey) {
    throw new Error(
      "LOBU_ARTIFACTS_S3_ACCESS_KEY_ID and LOBU_ARTIFACTS_S3_SECRET_ACCESS_KEY must be set together",
    );
  }
  return new BucketArtifactBackend(
    new S3Client({
      region: setting("REGION") ?? (endpoint ? "auto" : undefined),
      ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
      ...(accessKeyId && secretAccessKey
        ? { credentials: { accessKeyId, secretAccessKey } }
        : {}),
      // Each artifact carries its own SHA-256, checked on every read. The
      // SDK's extra default checksums are not supported by every provider.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    }),
    bucket,
  );
}
