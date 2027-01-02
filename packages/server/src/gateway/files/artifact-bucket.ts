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

/**
 * Artifacts in an S3-compatible bucket, shared by every replica.
 *
 * Objects cannot be renamed or written together, so `metadata.json` is the
 * commit marker: it is written last, and an artifact without it does not exist.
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

  private async put(key: string, body: Buffer | string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body }),
    );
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
    try {
      // Marker first: a crash after the artifact lands must still leave the
      // sweep a way to find it. A marker without its artifact is harmless.
      if (expiresAt !== undefined) {
        await this.put(
          `${ARTIFACT_EXPIRY_DIRNAME}/${expiryMarkerName(expiresAt, artifactId)}`,
          "",
        );
      }
      await this.put(`${artifactId}/${ARTIFACT_PAYLOAD_FILENAME}`, content);
      await this.put(`${artifactId}/${ARTIFACT_METADATA_FILENAME}`, metadata);
    } catch (error) {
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
    // Payload first: if the second delete fails, the artifact already reads as
    // missing and its metadata still names what a retry has to finish.
    await this.deleteObject(`${artifactId}/${ARTIFACT_PAYLOAD_FILENAME}`);
    await this.deleteObject(`${artifactId}/${ARTIFACT_METADATA_FILENAME}`);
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
