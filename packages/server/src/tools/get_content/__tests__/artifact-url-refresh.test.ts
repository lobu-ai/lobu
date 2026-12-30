import type { ContentItem } from '@lobu/connector-sdk';
import { describe, expect, test, vi } from 'vitest';
import { ArtifactStore } from '../../../gateway/files/artifact-store';
import type { ToolContext } from '../../registry';
import { refreshEventArtifactDownloadUrls } from '../render';

/** A URL shaped like one this gateway actually minted. */
const OURS = (artifactId: string) =>
  `https://gateway.example.test/lobu/api/v1/files/${artifactId}?token=stale`;

/** Records what it was asked to sign; never touches a filesystem. */
function recordingStore() {
  const calls: Array<{ artifactId: string; binding?: string }> = [];
  return {
    calls,
    buildDownloadUrl: (
      _publicGatewayUrl: string,
      artifactId: string,
      _ttlMs?: number,
      binding?: string
    ) => {
      calls.push({ artifactId, binding });
      return `https://fresh.example.test/${artifactId}?token=t`;
    },
  };
}

const ctx = { organizationId: 'org-1', userId: 'user-1', isAuthenticated: true } as ToolContext;

describe('refreshEventArtifactDownloadUrls', () => {
  test('issues a usable token bound to the event and the verified reader identity', () => {
    vi.stubEnv('ENCRYPTION_KEY', Buffer.alloc(32, 1).toString('hex'));
    try {
      const store = new ArtifactStore('/tmp/attachment-refresh-test');
      const artifactId = '11111111-1111-4111-8111-111111111111';
      const reader = { ...ctx, tokenType: 'oauth' as const, agentId: 'reader-agent', actingAutomationId: 7 };
      const items = [{
        id: 12, origin_id: 'source-item', connection_id: 42,
        attachments: [{ artifact_id: artifactId, download_url: OURS(artifactId) }],
      }];
      refreshEventArtifactDownloadUrls({
        items, ctx: reader, publicGatewayUrl: 'https://gateway.example.test/lobu', artifactStore: store,
      });
      const token = new URL(items[0].attachments[0].download_url).searchParams.get('token')!;
      expect(store.validateDownloadToken(token, artifactId)).toEqual({
        valid: true,
        binding: 'event:org-1:connection:42:source-item',
        reader: {
          eventId: 12, organizationId: 'org-1', userId: 'user-1', isAuthenticated: true,
          tokenType: 'oauth', agentId: 'reader-agent', actingAutomationId: 7,
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('re-mints each attachment URL under the event binding', () => {
    const store = recordingStore();
    const items = [
      {
        id: 1,
        origin_id: 'origin-1',
        connection_id: 42,
        feed_id: null,
        attachments: [
          { artifact_id: 'a1', download_url: OURS('a1') },
          { artifact_id: 'a2', download_url: OURS('a2') },
        ],
      },
    ] as unknown as ContentItem[];

    refreshEventArtifactDownloadUrls({
      items,
      ctx,
      publicGatewayUrl: 'https://gateway.example.test',
      artifactStore: store,
    });

    expect(store.calls).toEqual([
      { artifactId: 'a1', binding: 'event:org-1:connection:42:origin-1' },
      { artifactId: 'a2', binding: 'event:org-1:connection:42:origin-1' },
    ]);
    expect(items[0].attachments).toEqual([
      { artifact_id: 'a1', download_url: 'https://fresh.example.test/a1?token=t' },
      { artifact_id: 'a2', download_url: 'https://fresh.example.test/a2?token=t' },
    ]);
  });

  test('falls back to the feed scope when there is no connection', () => {
    const store = recordingStore();
    const items = [
      {
        id: 1,
        origin_id: 'origin-1',
        connection_id: null,
        feed_id: 7,
        attachments: [{ artifact_id: 'a1', download_url: OURS('a1') }],
      },
    ] as unknown as ContentItem[];

    refreshEventArtifactDownloadUrls({
      items,
      ctx,
      publicGatewayUrl: 'https://gateway.example.test',
      artifactStore: store,
    });

    expect(store.calls).toEqual([
      { artifactId: 'a1', binding: 'event:org-1:feed:7:origin-1' },
    ]);
  });

  test('leaves attachments it does not own untouched', () => {
    const store = recordingStore();
    const items = [
      {
        id: 1,
        origin_id: 'origin-1',
        connection_id: 42,
        feed_id: null,
        attachments: [
          // Connector-supplied external link: no artifact_id, not ours to sign.
          { url: 'https://files.slack.example/x.png' },
          // Names an artifact but carries no URL to refresh.
          { artifact_id: 'a1' },
          // Non-string artifact id.
          { artifact_id: 42, download_url: OURS('42') },
          // Ours by id, but the URL is somebody else's host/path shape.
          { artifact_id: 'a9', download_url: 'https://files.slack.example/a9' },
        ],
      },
      // No origin_id means no binding can be derived; skip the whole item
      // rather than sign something unverifiable.
      {
        id: 2,
        origin_id: '',
        attachments: [{ artifact_id: 'orphan', download_url: OURS('orphan') }],
      },
    ] as unknown as ContentItem[];

    refreshEventArtifactDownloadUrls({
      items,
      ctx,
      publicGatewayUrl: 'https://gateway.example.test',
      artifactStore: store,
    });

    expect(store.calls).toEqual([]);
    expect(items[0].attachments).toEqual([
      { url: 'https://files.slack.example/x.png' },
      { artifact_id: 'a1' },
      { artifact_id: 42, download_url: OURS('42') },
      { artifact_id: 'a9', download_url: 'https://files.slack.example/a9' },
    ]);
    expect(items[1].attachments).toEqual([
      { artifact_id: 'orphan', download_url: OURS('orphan') },
    ]);
  });
});
