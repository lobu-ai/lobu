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
import * as insertEventModule from '../../../utils/insert-event';
import type { ToolContext } from '../../../tools/registry';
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

  it('returns a link that opens, and never one signed for another reader', async () => {
    type Saved = { id: number; attachments: Array<{ artifact_id: string; download_url: string }> };
    const save = async (args: Record<string, unknown>, by = ctx()) => await saveContent(
      { entity_ids: [entityId], content: 'a photo', semantic_type: 'note', ...args } as never, {} as never, by
    ) as unknown as Saved;
    const open = async (url: string) => {
      const { pathname, search } = new URL(url);
      return (await createPublicFileRoutes(artifactStore).request(pathname.replace(/^\/lobu/, '') + search)).status;
    };
    const original = {
      idempotency_key: 'photo-original',
      attachments: [{ kind: 'image', filename: 'a.jpg', mime_type: 'image/jpeg', data: Buffer.from('photo').toString('base64') }],
    };
    const source = await save(original);
    expect(await open(source.attachments[0].download_url)).toBe(200);
    // A retry answers from the stored row, whose own link names no reader.
    expect(await open((await save(original)).attachments[0].download_url)).toBe(200);

    // The file stays with its restricted source; the note about it is open.
    const sql = getTestDb();
    const group = await createTestEntity({
      name: 'Photo group', entity_type: '$resource', organization_id: org.id, created_by: user.id,
    });
    await grantTestResource({ organizationId: org.id, userId: user.id, resourceId: group.id });
    await sql`UPDATE events SET entity_ids = entity_ids || ${group.id}::bigint WHERE id = ${source.id}`;
    const note = { idempotency_key: 'photo-copy', content: 'about the photo', attachments: source.attachments };
    const copy = await save(note);
    expect(copy.attachments[0].artifact_id).toBe(source.attachments[0].artifact_id);
    expect(await open(copy.attachments[0].download_url)).toBe(200);

    const colleague = await createTestUser({ email: 'artifact-colleague@example.com' });
    await addUserToOrganization(colleague.id, org.id, 'member');
    const replay = await save({ ...note, attachments: [] }, { ...ctx(), userId: colleague.id, memberRole: 'member' });
    expect(replay.id).toBe(copy.id);
    expect(await open(replay.attachments[0].download_url)).not.toBe(200);
    const [stored] = await sql`SELECT attachments->0->>'download_url' AS url FROM events WHERE id = ${copy.id}`;
    expect(await open(String(stored.url))).not.toBe(200);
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
