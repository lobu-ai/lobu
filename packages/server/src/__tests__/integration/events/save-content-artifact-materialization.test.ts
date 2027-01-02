/**
 * Integration test: save_memory materializes inline media into the
 * ArtifactStore before writing the event, the way connector ingest already
 * does.
 *
 * Two things were wrong before. `events` was the binary store for anything an
 * agent saved with attachments — the base64 stayed in the row. And the
 * attachment was whatever the caller handed us, so an agent could write an
 * arbitrary `artifact_id` into an event it controls; nothing bound the
 * reference to the event it lived on.
 */

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ArtifactStore,
  eventArtifactBinding,
} from '../../../gateway/files/artifact-store';
import { createPublicFileRoutes } from '../../../gateway/routes/public/files';
import * as lobuGateway from '../../../lobu/gateway';
import { sanitizeBrowserPayload } from '../../../utils/browser-ingestion-sanitizer';
import * as insertEventModule from '../../../utils/insert-event';
import type { ToolContext } from '../../../tools/registry';
import { getContent } from '../../../tools/get_content';
import { saveContent } from '../../../tools/save_content';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestEntity,
  createTestOrganization,
  createTestUser,
  grantTestResource,
} from '../../setup/test-fixtures';

describe('saveContent > inline attachment materialization', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let user: Awaited<ReturnType<typeof createTestUser>>;
  let entityId: number;
  let artifactsDir: string;
  let artifactStore: ArtifactStore;
  const previousEncryptionKey = process.env.ENCRYPTION_KEY;

  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();

    org = await createTestOrganization({ name: 'Artifact Materialization Org' });
    user = await createTestUser({ email: 'artifact-materialize@example.com' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const entity = await createTestEntity({
      name: 'Artifact Materialization Entity',
      organization_id: org.id,
    });
    entityId = entity.id;

    artifactsDir = mkdtempSync(join(tmpdir(), 'lobu-save-content-artifacts-'));
    process.env.ENCRYPTION_KEY = Buffer.from(
      '12345678901234567890123456789012'
    ).toString('base64');
    artifactStore = new ArtifactStore(artifactsDir);
    vi.spyOn(lobuGateway, 'getLobuCoreServices').mockReturnValue({
      getArtifactStore: () => artifactStore,
    } as ReturnType<typeof lobuGateway.getLobuCoreServices>);
  });

  afterAll(() => {
    vi.restoreAllMocks();
    if (previousEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = previousEncryptionKey;
    rmSync(artifactsDir, { recursive: true, force: true });
  });

  function ctx(): ToolContext {
    return {
      organizationId: org.id,
      userId: user.id,
      memberRole: 'owner',
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: false,
      allowCrossOrg: true,
      scopes: ['mcp:write'],
      sourceContext: null,
    } as ToolContext;
  }

  it('stores the bytes as a bound artifact and leaves a reference on the event', async () => {
    const bytes = Buffer.from('saved-memory-image-bytes');

    const result = await saveContent(
      {
        entity_ids: [entityId],
        title: 'photo note',
        content: 'a photo',
        semantic_type: 'note',
        attachments: [
          {
            kind: 'image',
            filename: 'note.jpg',
            mime_type: 'image/jpeg',
            data: bytes.toString('base64'),
            size_bytes: bytes.length,
          },
        ],
      } as never,
      {} as never,
      ctx()
    );

    const eventId = Number((result as { id: number | string }).id);
    const sql = getTestDb();
    const [row] = await sql`
      SELECT origin_id, attachments FROM events WHERE id = ${eventId}
    `;
    const stored = (row.attachments as Array<Record<string, unknown>>)[0];

    // The bytes are gone from the row.
    expect(stored).not.toHaveProperty('data');
    expect(stored.artifact_id).toEqual(expect.any(String));
    expect(stored.sha256).toEqual(expect.any(String));
    expect(stored.size_bytes).toBe(bytes.length);

    // …and readable from the store only under this event's binding.
    const binding = eventArtifactBinding({
      organizationId: org.id,
      originId: String(row.origin_id),
    });
    const bound = await artifactStore.read(String(stored.artifact_id), { binding });
    expect(bound?.bytes.equals(bytes)).toBe(true);

    const wrongBinding = await artifactStore.read(String(stored.artifact_id), {
      binding: eventArtifactBinding({
        organizationId: org.id,
        originId: 'some-other-event',
      }),
    });
    expect(wrongBinding).toBeNull();
  });

  describe('links', () => {
    type File = { artifact_id: string; download_url: string; url?: string };
    const save = async (args: Record<string, unknown>, by = ctx()) => await saveContent(
      { entity_ids: [entityId], content: 'a photo', semantic_type: 'note', ...args } as never, {} as never, by
    ) as unknown as { id: number; attachments: File[] };
    const read = async (id: number, by = ctx()) => {
      const { content } = await getContent({ content_ids: [id] } as never, {} as never, by);
      return (content[0]?.attachments as File[] | undefined)?.[0].download_url;
    };
    const stored = async (id: number) => {
      const [row] = await getTestDb()`SELECT attachments FROM events WHERE id = ${id}`;
      return (row.attachments as Array<Record<string, unknown>>)[0];
    };
    const open = async (url: string) => {
      const { pathname, search } = new URL(url);
      return (await createPublicFileRoutes(artifactStore).request(pathname.replace(/^\/lobu/, '') + search)).status;
    };
    const photo = () => ({
      kind: 'image', filename: 'a.jpg', mime_type: 'image/jpeg', data: Buffer.from('photo').toString('base64'),
    });

    it('keeps the file and makes every reader a link of their own', async () => {
      const source = await save({ attachments: [photo()] });
      const [file] = source.attachments;
      expect(await open(file.download_url)).toBe(200);
      expect(await stored(source.id)).not.toHaveProperty('download_url');

      // The photo belongs to a restricted note; an open note reuses it.
      const group = await createTestEntity({
        name: 'Photo group', entity_type: '$resource', organization_id: org.id, created_by: user.id,
      });
      await grantTestResource({ organizationId: org.id, userId: user.id, resourceId: group.id });
      await getTestDb()`UPDATE events SET entity_ids = entity_ids || ${group.id}::bigint WHERE id = ${source.id}`;
      const page = 'https://photos.example.test/album';
      const note = { idempotency_key: 'photo-note', content: 'about the photo', attachments: [{ ...file, url: page }] };
      const copy = await save(note);
      expect(copy.attachments[0].url).toBe(page);
      expect(copy.attachments[0].artifact_id).toBe(file.artifact_id);
      expect(await open(copy.attachments[0].download_url)).toBe(200);
      expect(await open((await read(copy.id))!)).toBe(200);
      expect(await stored(copy.id)).not.toHaveProperty('download_url');

      const colleague = await createTestUser({ email: 'artifact-colleague@example.com' });
      await addUserToOrganization(colleague.id, org.id, 'member');
      const as = { ...ctx(), userId: colleague.id, memberRole: 'member' };
      expect(await open((await read(copy.id, as))!)).toBe(404);
      const replay = await save({ ...note, attachments: [] }, as);
      expect(replay.id).toBe(copy.id);
      expect(await open(replay.attachments[0].download_url)).toBe(404);
      // A link that names nobody opens no event's file, whoever asks for it.
      expect(await open(artifactStore.buildDownloadUrl('http://localhost/lobu', file.artifact_id))).toBe(404);
    });

    it('answers a retry that sends an expired link with one that opens', async () => {
      const first = await save({ idempotency_key: 'expired-link', attachments: [photo()] });
      const [file] = first.attachments;
      const expired = artifactStore.buildDownloadUrl('http://localhost/lobu', file.artifact_id, -1);
      expect(await open(expired)).toBe(401);
      const retry = await save({ idempotency_key: 'expired-link', attachments: [{ ...file, download_url: expired }] });
      expect(retry.id).toBe(first.id);
      expect(await open(retry.attachments[0].download_url)).toBe(200);
    });

    it('opens a file whose stored link had its token blanked', async () => {
      // Browser events used to keep the link, with every token in it blanked.
      const { id, attachments } = await save({ attachments: [photo()] });
      const blanked = sanitizeBrowserPayload(attachments);
      expect(await open(blanked[0].download_url)).toBe(401);
      const sql = getTestDb();
      await sql`UPDATE events SET attachments = ${sql.json(blanked as never)} WHERE id = ${id}`;
      expect(await open((await read(id))!)).toBe(200);
    });

    it('follows the newest version of the event the file was stored with', async () => {
      const originId = 'resynced-photo';
      const put = (entityIds: number[], content: string, attachments?: unknown[]) => insertEventModule.insertEvent({
        entityIds, organizationId: org.id, originId, content, semanticType: 'note', attachments,
      });
      const file = await artifactStore.publish({
        buffer: Buffer.from('photo'), filename: 'a.jpg', publicGatewayUrl: 'http://localhost/lobu',
        binding: eventArtifactBinding({ organizationId: org.id, originId }),
      });
      const first = await put([entityId], 'open', [{ artifact_id: file.artifactId, download_url: file.downloadUrl }]);
      const url = (await read(Number(first.id)))!;
      expect(await open(url)).toBe(200);
      const closed = await createTestEntity({
        name: 'Closed group', entity_type: '$resource', organization_id: org.id, created_by: user.id,
      });
      await put([entityId, closed.id], 'moved');
      expect(await open(url)).toBe(404);
    });

    it('stops opening files of a deleted public workspace', async () => {
      const { id } = await save({ attachments: [photo()] });
      const sql = getTestDb();
      await sql`UPDATE organization SET visibility = 'public' WHERE id = ${org.id}`;
      try {
        const visitor = { ...ctx(), userId: null, memberRole: null, isAuthenticated: false, tokenType: 'anonymous', scopes: null } as ToolContext;
        const url = (await read(id, visitor))!;
        expect(await open(url)).toBe(200);
        await sql`UPDATE organization SET metadata = ${JSON.stringify({ deletion_requested_at: new Date().toISOString() })} WHERE id = ${org.id}`;
        expect(await open(url)).toBe(404);
      } finally {
        await sql`UPDATE organization SET visibility = 'private', metadata = NULL WHERE id = ${org.id}`;
      }
    });

    it.each([
      'https://files.example.test/api/v1/files/11111111-1111-4111-8111-111111111111?version=7#page=2',
      'https://other-lobu.example.test/api/v1/files/11111111-1111-4111-8111-111111111111?token=aa%3Abb%3Acc',
    ])('leaves the outside link %s as it came', async (url) => {
      const attachment = { kind: 'file', artifact_id: new URL(url).pathname.split('/').at(-1), download_url: url };
      const { id, attachments } = await save({ attachments: [attachment] });
      expect(attachments).toEqual([attachment]);
      expect(await stored(id)).toEqual(attachment);
      expect(await read(id)).toBe(url);
    });
  });

  it('deletes what it published when the insert fails', async () => {
    // Publishing escapes the insert, so a row that never lands leaves bytes on
    // the volume with no owner unless the failure path reclaims them.
    const before = readdirSync(artifactsDir);
    const bytes = Buffer.from('bytes-for-a-doomed-insert');
    const insertSpy = vi
      .spyOn(insertEventModule, 'insertEvent')
      .mockRejectedValueOnce(new Error('insert exploded'));

    await expect(
      saveContent(
        {
          entity_ids: [entityId],
          title: 'doomed',
          content: 'doomed',
          semantic_type: 'note',
          attachments: [
            {
              kind: 'image',
              filename: 'doomed.jpg',
              mime_type: 'image/jpeg',
              data: bytes.toString('base64'),
              size_bytes: bytes.length,
            },
          ],
        } as never,
        {} as never,
        ctx()
      )
    ).rejects.toThrow('insert exploded');

    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(readdirSync(artifactsDir).sort()).toEqual(before.sort());
    insertSpy.mockRestore();
  });

  it('passes through an attachment that carries no inline bytes', async () => {
    const result = await saveContent(
      {
        entity_ids: [entityId],
        title: 'link note',
        content: 'a link',
        semantic_type: 'note',
        attachments: [{ kind: 'file', filename: 'remote.pdf', url: 'https://example/remote.pdf' }],
      } as never,
      {} as never,
      ctx()
    );

    const eventId = Number((result as { id: number | string }).id);
    const sql = getTestDb();
    const [row] = await sql`SELECT attachments FROM events WHERE id = ${eventId}`;
    const stored = (row.attachments as Array<Record<string, unknown>>)[0];

    expect(stored).toEqual({
      kind: 'file',
      filename: 'remote.pdf',
      url: 'https://example/remote.pdf',
    });
  });
});
