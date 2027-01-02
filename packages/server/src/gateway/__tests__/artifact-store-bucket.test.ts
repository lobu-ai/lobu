import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { ArtifactStorageError, ArtifactStore, runArtifactBinding } from "../files/artifact-store.js";

/**
 * The store through the real S3 client, over HTTP. ARTIFACTS_TEST_S3_ENDPOINT
 * points it at a real server (MinIO with synthetic/synthetic-secret); without
 * it, the few S3 calls the store makes are answered in process.
 */
function serveS3() {
  const objects = new Map<string, Uint8Array>();
  const missing = (code: string) =>
    new Response(`<Error><Code>${code}</Code></Error>`, { status: 404, headers: { "Content-Type": "application/xml" } });
  return Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const [bucket, ...rest] = decodeURIComponent(url.pathname).slice(1).split("/");
      const key = rest.join("/");
      if (!key && request.method === "PUT") {
        objects.set(`${bucket}/`, new Uint8Array());
        return new Response();
      }
      if (!key && request.method === "DELETE") {
        objects.delete(`${bucket}/`);
        return new Response(null, { status: 204 });
      }
      if (!objects.has(`${bucket}/`)) return missing("NoSuchBucket");
      if (!key) {
        const start = `${bucket}/${url.searchParams.get("prefix") ?? ""}`;
        const size = Number(url.searchParams.get("max-keys") ?? 2);
        const after = url.searchParams.get("continuation-token") ?? "";
        const keys = [...objects.keys()].filter((k) => k !== `${bucket}/` && k.startsWith(start) && k > after).sort();
        const page = keys.slice(0, size);
        return new Response(
          `<ListBucketResult><IsTruncated>${keys.length > page.length}</IsTruncated>` +
            (keys.length > page.length ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : "") +
            page.map((k) => `<Contents><Key>${k.slice(bucket!.length + 1)}</Key></Contents>`).join("") +
            "</ListBucketResult>",
          { headers: { "Content-Type": "application/xml" } },
        );
      }
      const name = `${bucket}/${key}`;
      if (request.method === "PUT") {
        if (request.headers.get("if-none-match") === "*" && objects.has(name)) {
          return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
        }
        objects.set(name, new Uint8Array(await request.arrayBuffer()));
        return new Response();
      }
      if (request.method === "DELETE") {
        objects.delete(name);
        return new Response(null, { status: 204 });
      }
      const body = objects.get(name);
      return body ? new Response(body) : missing("NoSuchKey");
    },
  });
}

describe("ArtifactStore in a bucket", () => {
  const PREFIX = "LOBU_ARTIFACTS_S3_";
  const previous = new Map<string, string | undefined>();
  const setEnv = (name: string, value: string | undefined) => {
    if (!previous.has(name)) previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  let server: ReturnType<typeof serveS3> | undefined;
  let endpoint: string;
  let client: S3Client;
  let bucket: string;

  beforeAll(() => {
    if (!process.env.ARTIFACTS_TEST_S3_ENDPOINT) server = serveS3();
    endpoint = process.env.ARTIFACTS_TEST_S3_ENDPOINT ?? `http://127.0.0.1:${server!.port}`;
    client = new S3Client({
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic-secret" },
    });
  });

  afterAll(() => server?.stop(true));

  beforeEach(async () => {
    bucket = `artifacts-${randomUUID()}`;
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    setEnv("ENCRYPTION_KEY", Buffer.from("12345678901234567890123456789012").toString("base64"));
    // Production without a directory: only the bucket makes this valid.
    setEnv("ENVIRONMENT", "production");
    setEnv("LOBU_ARTIFACTS_DIR", undefined);
    setEnv(`${PREFIX}BUCKET`, bucket);
    setEnv(`${PREFIX}ENDPOINT`, endpoint);
    setEnv(`${PREFIX}REGION`, "us-east-1");
    setEnv(`${PREFIX}ACCESS_KEY_ID`, "synthetic");
    setEnv(`${PREFIX}SECRET_ACCESS_KEY`, "synthetic-secret");
  });

  afterEach(async () => {
    for (const Key of await keys()) await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
    await client.send(new DeleteBucketCommand({ Bucket: bucket }));
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    previous.clear();
  });

  const keys = async () =>
    ((await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1000 }))).Contents ?? [])
      .map(({ Key }) => Key!)
      .sort();
  const artifactKeys = async () => (await keys()).filter((key) => !key.startsWith(".expiring/"));
  /** Requests whose command and key match fail, as in an outage. */
  const outage = (...failing: string[]) => {
    const send = S3Client.prototype.send;
    return spyOn(S3Client.prototype, "send").mockImplementation(function (this: S3Client, command: any) {
      const request = `${command.constructor.name} ${command.input.Key}`;
      if (failing.some((part) => request.endsWith(part) || request.startsWith(part))) {
        return Promise.reject(new Error("injected outage"));
      }
      return send.call(this, command);
    } as never);
  };
  const publish = (store: ArtifactStore, extra: Partial<Parameters<ArtifactStore["publish"]>[0]> = {}) =>
    store.publish({
      buffer: Buffer.from("shared bytes"),
      filename: "mémory photo.webp",
      contentType: "image/webp",
      publicGatewayUrl: "https://lobu.example.com",
      ...extra,
    });

  test("another replica reads, limits and deletes what one replica stored", async () => {
    const binding = runArtifactBinding(314);
    const { artifactId, sha256 } = await publish(new ArtifactStore(), { binding });
    // The same names as on disk, so existing files move by copying them.
    expect(await artifactKeys()).toEqual([`${artifactId}/content`, `${artifactId}/metadata.json`]);

    const replica = new ArtifactStore();
    const stored = await replica.read(artifactId, { binding });
    expect(stored?.bytes).toEqual(Buffer.from("shared bytes"));
    expect(stored?.metadata).toMatchObject({ filename: "mémory photo.webp", contentType: "image/webp", binding, sha256 });
    expect(await replica.read(artifactId, { binding: runArtifactBinding(315) })).toBeNull();
    expect(await replica.read(artifactId, { binding, maxBytes: 11 })).toBeNull();
    expect(await replica.inspect(randomUUID())).toBeNull();
    expect(await replica.read(`../${bucket}/${artifactId}`)).toBeNull();

    await replica.delete(artifactId);
    await replica.delete(artifactId);
    expect(await replica.read(artifactId)).toBeNull();
    expect(await artifactKeys()).toEqual([]);
  });

  test("an id that is taken keeps its file, whatever the second publish does", async () => {
    const store = new ArtifactStore();
    const binding = runArtifactBinding(314);
    const { artifactId } = await publish(store, { binding });
    const again = { artifactId, buffer: Buffer.from("other bytes"), retainMs: 1_000 };
    await expect(publish(store, again)).rejects.toBeInstanceOf(ArtifactStorageError);
    const failing = outage("PutObjectCommand " + artifactId);
    await expect(publish(store, again)).rejects.toBeInstanceOf(ArtifactStorageError);
    failing.mockRestore();
    // The refused publishes left expiry markers that name this file.
    await store.sweepExpired(Date.now() + 2_000);
    expect((await store.read(artifactId, { binding }))?.bytes).toEqual(Buffer.from("shared bytes"));
  });

  test("the sweep finishes what an outage interrupted", async () => {
    const store = new ArtifactStore();
    const deleted = await publish(store);
    const kept = await publish(store);

    let failing = outage("/metadata.json", "DeleteObjectCommand");
    await expect(publish(store)).rejects.toBeInstanceOf(ArtifactStorageError);
    failing.mockRestore();
    failing = outage(`DeleteObjectCommand ${deleted.artifactId}/content`);
    await expect(store.delete(deleted.artifactId)).rejects.toBeInstanceOf(ArtifactStorageError);
    failing.mockRestore();
    expect(await store.inspect(deleted.artifactId)).toBeNull();
    expect((await artifactKeys()).filter((key) => !key.startsWith(kept.artifactId))).toHaveLength(2);

    // Nothing is touched while a publish or delete could still be running.
    await store.sweepExpired();
    expect(await artifactKeys()).toHaveLength(4);
    await store.sweepExpired(Date.now() + 2 * 60 * 60 * 1000);
    expect(await keys()).toEqual([`${kept.artifactId}/content`, `${kept.artifactId}/metadata.json`]);
  });

  test("refuses changed or half-stored files", async () => {
    const store = new ArtifactStore();
    const { artifactId } = await publish(store);
    const put = (key: string, body: string) =>
      client.send(new PutObjectCommand({ Bucket: bucket, Key: `${artifactId}/${key}`, Body: body }));
    await put("content", "SHARED BYTES");
    expect(await store.read(artifactId)).toBeNull();
    await put("content", "x".repeat(64));
    expect(await store.read(artifactId)).toBeNull();
    await put("metadata.json", "x".repeat(128 * 1024));
    expect(await store.inspect(artifactId)).toBeNull();

    const half = randomUUID();
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: `${half}/content`, Body: "never committed" }));
    expect(await store.read(half)).toBeNull();
  });

  test("replicas sweeping at once delete expired files and keep the rest", async () => {
    const store = new ArtifactStore();
    const due = [];
    for (let i = 0; i < 3; i += 1) due.push(await publish(store, { retainMs: 1_000 }));
    const later = await publish(store, { retainMs: 60_000 });
    const kept = await publish(store);

    await Promise.all([1, 2].map(() => new ArtifactStore().sweepExpired(Date.now() + 1_000)));

    const left = await keys();
    for (const { artifactId } of due) expect(left.join()).not.toContain(artifactId);
    // One for the later file, one to check that the kept one is complete.
    expect(left.filter((key) => key.startsWith(".expiring/"))).toHaveLength(2);
    expect(await store.read(later.artifactId)).not.toBeNull();
    expect(await store.read(kept.artifactId)).not.toBeNull();
  });

  test("a storage failure is never reported as a missing file", async () => {
    setEnv(`${PREFIX}BUCKET`, `absent-${randomUUID()}`);
    const store = new ArtifactStore();
    await expect(store.read(randomUUID())).rejects.toBeInstanceOf(ArtifactStorageError);
    await expect(publish(store)).rejects.toBeInstanceOf(ArtifactStorageError);
    await expect(store.sweepExpired()).rejects.toBeInstanceOf(ArtifactStorageError);
  });

  test("refuses half a key pair at startup", () => {
    setEnv(`${PREFIX}SECRET_ACCESS_KEY`, undefined);
    expect(() => new ArtifactStore()).toThrow("must be set together");
  });
});
