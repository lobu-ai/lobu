import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getUnreadCount, listNotifications, markAsRead } from '../../../notifications/service';
import { notifyConnectionPermissionRequest } from '../../../notifications/triggers';
import { listOrgActivity } from '../../../tools/admin/manage_operations/activity-feed';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { addUserToOrganization, createTestConnection, createTestEvent, createTestOrganization, createTestUser, seedOwnerContext } from '../../setup/test-fixtures';

async function seed() {
  const { org, user } = await seedOwnerContext({ orgName: 'Synthetic consent notifications' });
  const other = await createTestUser({ name: 'Synthetic workspace administrator' });
  await addUserToOrganization(other.id, org.id, 'admin');
  const connection = await createTestConnection({ organization_id: org.id, created_by: user.id,
    connector_key: 'synthetic.oauth', display_name: 'Synthetic personal account', visibility: 'private',
    status: 'pending_auth', createDefaultFeed: false });
  await notifyConnectionPermissionRequest({ orgId: org.id, connectionId: connection.id, connectorKey: 'synthetic.oauth' });
  return { org, user, other, connection, options: { organizationId: org.id, userId: user.id } };
}

describe('connection authorization notification lifecycle', () => {
  beforeEach(cleanupTestDatabase);

  it('targets the account owner and keeps unresolved authorization in attention after opening', async () => {
    const s = await seed();
    expect((await listNotifications({ ...s.options, userId: s.other.id })).notifications).toHaveLength(0);
    const initial = await listNotifications({ ...s.options, attentionOnly: true });
    expect(initial.notifications).toHaveLength(1);
    await markAsRead(s.org.id, s.user.id, Number(initial.notifications[0].id));
    expect((await listNotifications({ ...s.options, attentionOnly: true })).notifications).toHaveLength(1);
    expect(await getUnreadCount(s.org.id, s.user.id)).toBe(0);
    const activity = await listOrgActivity({ ...s.options, ownerSlug: s.org.slug, includeRuns: false });
    expect(activity.items).toEqual(expect.arrayContaining([expect.objectContaining({
      notification_id: Number(initial.notifications[0].id), interaction_type: 'authorization', interaction_status: 'pending',
    })]));
  });

  it('does not associate malformed resource ids with an owner or break the inbox', async () => {
    const s = await seed();
    for (const resource_id of [`0${s.connection.id}`, '9'.repeat(20)]) {
      const event = await createTestEvent({ organization_id: s.org.id, semantic_type: 'notification',
        title: 'Unmatched request', content: 'Synthetic request',
        metadata: { notification_type: 'connection_permission_request', resource_type: 'connection', resource_id } });
      await getTestDb()`INSERT INTO notification_targets (event_id, user_id) VALUES (${event.id}, ${s.user.id})`;
    }
    const { notifications } = await listNotifications(s.options);
    expect(notifications.map(n => n.resource_id)).toEqual([String(s.connection.id)]);
    expect(await getUnreadCount(s.org.id, s.user.id)).toBe(1);
  });

  it('prioritizes unresolved authorization before newer unread messages within the attention limit', async () => {
    const s = await seed();
    const initial = await listNotifications(s.options);
    const id = Number(initial.notifications[0].id);
    await markAsRead(s.org.id, s.user.id, id);
    const message = await createTestEvent({ organization_id: s.org.id, semantic_type: 'notification', title: 'Newer message', content: 'Synthetic unread notification' });
    await getTestDb()`INSERT INTO notification_targets (event_id, user_id) VALUES (${message.id}, ${s.user.id})`;
    const attention = await listNotifications({ ...s.options, attentionOnly: true, limit: 1 });
    expect(attention.notifications.map((item) => Number(item.id))).toEqual([id]);
  });

  it.each(['active', 'deleted'] as const)('resolves an unread request when its connection is %s', async (change) => {
    const s = await seed();
    const sql = getTestDb();
    if (change === 'deleted') await sql`UPDATE connections SET deleted_at = NOW() WHERE id = ${s.connection.id}`;
    else await sql`UPDATE connections SET status = 'active' WHERE id = ${s.connection.id}`;
    expect((await listNotifications({ ...s.options, attentionOnly: true })).notifications).toHaveLength(0);
    expect(await getUnreadCount(s.org.id, s.user.id)).toBe(0);
    const history = await listNotifications(s.options);
    expect(history.notifications).toHaveLength(1);
    expect(history.notifications[0].title).not.toContain('needs authorization');
  });
});

describe('grant reauthorization notice for an owner outside the connection workspace', () => {
  const savedLenders = process.env.LOBU_MANAGED_AUTH_ORGS;
  beforeEach(cleanupTestDatabase);
  afterEach(() => {
    if (savedLenders === undefined) delete process.env.LOBU_MANAGED_AUTH_ORGS;
    else process.env.LOBU_MANAGED_AUTH_ORGS = savedLenders;
  });

  /** A connection owned by someone who is not a member of its workspace, as a managed grant's owner is. */
  async function seedOutsideOwner(opts: {
    lender: boolean; consentOnly: boolean; personalOrg?: boolean; reason?: 'setup' | 'grant_rejected';
  }) {
    const sql = getTestDb();
    const workspace = await createTestOrganization({ name: 'Synthetic lending workspace', visibility: 'public' });
    process.env.LOBU_MANAGED_AUTH_ORGS = opts.lender ? workspace.slug.toUpperCase() : '';
    const owner = await createTestUser({ name: 'Synthetic grant owner' });
    const home = await createTestOrganization({ name: 'Synthetic owner home' });
    await addUserToOrganization(owner.id, home.id, 'owner');
    if (opts.personalOrg ?? true) {
      await sql`UPDATE organization SET metadata = ${JSON.stringify({ personal_org_for_user_id: owner.id })} WHERE id = ${home.id}`;
    }
    const connection = await createTestConnection({ organization_id: workspace.id, created_by: owner.id,
      connector_key: 'synthetic.oauth', slug: 'synthetic-managed-grant', display_name: 'Synthetic managed grant', visibility: 'private', status: 'revoked',
      createDefaultFeed: false, ...(opts.consentOnly ? { config: { consent_only: true } } : {}) });
    await notifyConnectionPermissionRequest({ orgId: workspace.id, connectionId: connection.id,
      connectorKey: 'synthetic.oauth', reason: opts.reason ?? 'grant_rejected' });
    return { workspace, owner, home, connection };
  }

  async function targetedOrgs(userId: string) {
    const rows = await getTestDb()`
      SELECT e.organization_id FROM notification_targets t JOIN events e ON e.id = t.event_id WHERE t.user_id = ${userId}`;
    return rows.map((row) => row.organization_id as string);
  }

  it('tells the owner of a consent-only lender grant in their personal workspace, without a lender link', async () => {
    const s = await seedOutsideOwner({ lender: true, consentOnly: true });
    expect(await targetedOrgs(s.owner.id)).toEqual([s.home.id]);
    const { notifications } = await listNotifications({ organizationId: s.home.id, userId: s.owner.id, attentionOnly: true });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ title: expect.stringContaining('Synthetic managed grant'),
      resource_url: null, resource_type: null, resource_id: null });
    // A connector-only retry is ambiguous across several grants, so the notice names the exact one.
    const body = String(notifications[0].body);
    for (const part of ['connect_managed', `managed_by_org '${s.workspace.slug}'`, `slug 'synthetic-managed-grant'`,
      `managedBy: { org: '${s.workspace.slug}', connectionSlug: 'synthetic-managed-grant' }`]) expect(body).toContain(part);
    const [event] = await getTestDb()`SELECT payload_data FROM events WHERE id = ${Number(notifications[0].id)}`;
    expect(event.payload_data).toMatchObject({ connector: 'synthetic.oauth', managed_by_org: s.workspace.slug,
      connection_slug: 'synthetic-managed-grant' });
    expect(await getUnreadCount(s.home.id, s.owner.id)).toBe(1);
  });

  it.each([
    ['the workspace is not a lender', { lender: false, consentOnly: true }],
    ['the connection is not a consent-only grant', { lender: true, consentOnly: false }],
    ['the owner has no personal workspace', { lender: true, consentOnly: true, personalOrg: false }],
    // connect_managed creates the pending grant and already hands its owner the consent link.
    ['the grant is only pending its first authorization', { lender: true, consentOnly: true, reason: 'setup' as const }],
  ])('sends nothing when %s', async (_case, opts) => {
    const s = await seedOutsideOwner(opts);
    expect(await targetedOrgs(s.owner.id)).toEqual([]);
  });

  it('keeps notifying a member owner in the connection workspace with its connection link', async () => {
    const { org, user } = await seedOwnerContext({ orgName: 'Synthetic member lender', visibility: 'public' });
    process.env.LOBU_MANAGED_AUTH_ORGS = org.slug;
    const connection = await createTestConnection({ organization_id: org.id, created_by: user.id,
      connector_key: 'synthetic.oauth', visibility: 'private', status: 'revoked', createDefaultFeed: false,
      config: { consent_only: true } });
    await notifyConnectionPermissionRequest({ orgId: org.id, connectionId: connection.id,
      connectorKey: 'synthetic.oauth', reason: 'grant_rejected' });
    expect(await targetedOrgs(user.id)).toEqual([org.id]);
    const { notifications } = await listNotifications({ organizationId: org.id, userId: user.id });
    expect(notifications).toEqual([expect.objectContaining({ type: 'connection_permission_request',
      resource_type: 'connection', resource_id: String(connection.id),
      resource_url: `/${org.slug}/connectors/synthetic.oauth/${connection.id}` })]);
  });
});
