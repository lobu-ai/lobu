import { describe, expect, it } from 'vitest';
import {
  EVENT_RECALL_IDENTITY_NAMESPACES,
  getIdentityNamespaceDefinition,
  IDENTITY,
  IDENTITY_NAMESPACE_REGISTRY,
  isEventRecallIdentityNamespace,
  normalizeIdentifier,
} from '../index';

describe('identity namespace registry (generic only)', () => {
  it('registers only the generic, provider-agnostic namespaces', () => {
    const namespaces = IDENTITY_NAMESPACE_REGISTRY.map((def) => def.namespace).sort();
    expect(namespaces).toEqual(
      ['auth_user_id', 'email', 'email_domain', 'phone'].sort()
    );
  });

  it('exposes the generic event-recall namespaces (email, phone, auth_user_id)', () => {
    expect(EVENT_RECALL_IDENTITY_NAMESPACES).toContain(IDENTITY.EMAIL);
    expect(EVENT_RECALL_IDENTITY_NAMESPACES).toContain(IDENTITY.PHONE);
    expect(EVENT_RECALL_IDENTITY_NAMESPACES).toContain(IDENTITY.AUTH_USER_ID);
    // email_domain is a derivation key, never a recall key.
    expect(EVENT_RECALL_IDENTITY_NAMESPACES).not.toContain(IDENTITY.EMAIL_DOMAIN);
  });

  it('registers email_domain as a derived, non-recall person namespace', () => {
    expect(getIdentityNamespaceDefinition(IDENTITY.EMAIL_DOMAIN)).toMatchObject({
      subjectKind: 'person',
      normalizer: 'email_domain',
      eventRecallIndexed: false,
    });
    expect(isEventRecallIdentityNamespace(IDENTITY.EMAIL_DOMAIN)).toBe(false);
  });

  it('normalizes email_domain from a full email or a bare domain, rejecting junk', () => {
    expect(normalizeIdentifier(IDENTITY.EMAIL_DOMAIN, 'Alice@Anthropic.com')).toBe(
      'anthropic.com'
    );
    expect(normalizeIdentifier(IDENTITY.EMAIL_DOMAIN, '  dev@ACME.CO.UK  ')).toBe(
      'acme.co.uk'
    );
    expect(normalizeIdentifier(IDENTITY.EMAIL_DOMAIN, 'Example.COM')).toBe('example.com');
    expect(normalizeIdentifier(IDENTITY.EMAIL_DOMAIN, 'notadomain')).toBeNull();
    expect(normalizeIdentifier(IDENTITY.EMAIL_DOMAIN, 'a@b@c.com')).toBeNull();
    expect(normalizeIdentifier(IDENTITY.EMAIL_DOMAIN, '')).toBeNull();
  });

  it('falls back to trim for an unregistered (connector-owned) namespace', () => {
    // A connector namespace the SDK no longer knows about gets basic hygiene,
    // not a crash — the connector module does the real normalization upstream.
    expect(normalizeIdentifier('x_user_id', '  001234  ')).toBe('001234');
  });
});
