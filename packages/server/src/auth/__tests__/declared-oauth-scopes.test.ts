import { describe, expect, it } from 'vitest';
import { declaredOAuthScopes } from '../oauth/scopes';

const DRIVE_READONLY = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';

describe('declaredOAuthScopes', () => {
  it('unions login, required, optional and keyed feed scopes in declaration order', () => {
    expect(
      declaredOAuthScopes(
        {
          loginScopes: ['openid', 'email'],
          requiredScopes: [DRIVE_READONLY],
          optionalScopes: [DRIVE_FILE],
        },
        { files: { requiredScopes: ['feed.read'] }, media: { requiredScopes: ['media.read'] } }
      )
    ).toEqual(['openid', 'email', DRIVE_READONLY, DRIVE_FILE, 'feed.read', 'media.read']);
  });

  it('counts optional scopes as declared even when nothing requests them', () => {
    const declared = declaredOAuthScopes(
      { requiredScopes: [DRIVE_READONLY], optionalScopes: [DRIVE_FILE] },
      null
    );
    expect(declared).toContain(DRIVE_FILE);
  });

  it('reads feed requirements from list-shaped schemas too', () => {
    expect(
      declaredOAuthScopes({ requiredScopes: ['base'] }, [
        { key: 'items', requiredScopes: ['items.read'] },
        { key: 'media', requiredScopes: ['media.read', 'items.read'] },
      ])
    ).toEqual(['base', 'items.read', 'media.read']);
  });

  it('dedupes across sources and trims whitespace', () => {
    expect(
      declaredOAuthScopes(
        { loginScopes: ['openid', ' email '], requiredScopes: 'openid profile', optionalScopes: ['profile'] },
        { items: { requiredScopes: ['email', ''] } }
      )
    ).toEqual(['openid', 'email', 'profile']);
  });

  it('returns nothing for a missing method, malformed scope fields and an empty feeds schema', () => {
    expect(declaredOAuthScopes(null, null)).toEqual([]);
    expect(declaredOAuthScopes(undefined, {})).toEqual([]);
    expect(
      declaredOAuthScopes({ loginScopes: 42, requiredScopes: { not: 'a list' } }, { items: {} })
    ).toEqual([]);
  });
});
