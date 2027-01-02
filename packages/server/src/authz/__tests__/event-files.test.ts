import { describe, expect, test, vi } from 'vitest';
import { ArtifactStore, eventArtifactBinding, parseEventArtifactBinding } from '../../gateway/files/artifact-store';
import type { ToolContext } from '../../tools/registry';
import { withFileLinks } from '../event-files';

describe('withFileLinks', () => {
  test('names the verified reader and nothing about their current access', () => {
    vi.stubEnv('ENCRYPTION_KEY', Buffer.alloc(32, 1).toString('hex'));
    try {
      const artifactId = '11111111-1111-4111-8111-111111111111';
      const identity = {
        organizationId: 'org-1', userId: 'user-1', isAuthenticated: true,
        tokenType: 'oauth' as const, agentId: 'reader-agent', actingAutomationId: 7,
      };
      const [file] = withFileLinks<{ artifact_id: string; download_url?: string }>(
        [{ artifact_id: artifactId }], { ...identity, memberRole: 'owner', scopes: ['mcp:admin'] } as unknown as ToolContext
      );
      const token = new URL(file!.download_url!).searchParams.get('token')!;
      expect(new ArtifactStore('/tmp/event-files-test').validateDownloadToken(token, artifactId))
        .toEqual({ valid: true, reader: identity });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('parseEventArtifactBinding', () => {
  test.each([
    { organizationId: 'org-1', connectionId: 42, feedId: null, originId: 'https://example.test/a:b\nc' },
    { organizationId: 'org-1', connectionId: null, feedId: 7, originId: 'feed:8:x' },
    { organizationId: 'org-1', connectionId: null, feedId: null, originId: 'connection:9:x' },
  ])('reads back what eventArtifactBinding wrote: $originId', (owner) => {
    expect(parseEventArtifactBinding(eventArtifactBinding(owner))).toEqual(owner);
  });

  test.each([undefined, '', 'run:1', 'event:org-1', 'event:org-1:connection:x:y', 'event:org-1:unscoped:'])(
    'finds no event in %s', (binding) => expect(parseEventArtifactBinding(binding)).toBeUndefined()
  );
});
