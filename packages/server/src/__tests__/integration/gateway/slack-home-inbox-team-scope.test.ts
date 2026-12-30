/**
 * Real-Postgres reproducer: Slack App Home inbox MUST be scoped by team_id.
 *
 * Bug (pi blocker): `resolveSlackHomeUserInbox` looked up the viewing Slack
 * user's Lobu identity by `platform_user_id` alone:
 *
 *   WHERE platform = 'slack' AND platform_user_id = ${slackUserId}
 *
 * Slack user ids are only unique WITHIN a workspace, so two different Lobu
 * users in two different Slack workspaces can share the same
 * `platform_user_id`. With both rows present the un-scoped query matched BOTH
 * (LIMIT 2 → length 2), and the function bailed to `null` — but the underlying
 * lookup had no workspace boundary at all, so a single-identity collision would
 * have surfaced the WRONG user's notifications/org on the home tab.
 *
 * Fix: scope by the connection's Slack team_id —
 *
 *   WHERE platform = 'slack' AND team_id = ${teamId} AND platform_user_id = ${slackUserId}
 *
 * — where `teamId` is the real workspace id for OAuth installs and '' for the
 * hosted-preview connection (which writes identity rows with team_id='').
 *
 * This drives the REAL exported `resolveSlackHomeUserInbox` against the test
 * Postgres. It seeds two identities sharing `platform_user_id='U_COLLIDE'` in
 * different workspaces ('T_AAA'→userA, 'T_BBB'→userB), each with its own org +
 * notification, and asserts the lookup returns exactly the scoped user's data
 * and never the other workspace's.
 *
 * Red/green proof (run manually, reported in the PR): reverting the query to
 * the un-scoped form (`team_id = ${teamId} AND` removed) makes the collision
 * case return null (length-2 ambiguity) instead of userA's inbox → tests FAIL.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  resolveSlackHomeContext,
  resolveSlackHomeUserInbox,
} from '../../../gateway/connections/chat-instance-manager';
import { registerSlackAppHome } from '../../../gateway/connections/slack-platform-bridge';
import { createNotificationForUsers, getUnreadCount, listNotifications, markAllAsRead } from '../../../notifications/service';
import { notifyInvitationReceived } from '../../../notifications/triggers';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestConnectorDefinition,
  createTestEvent,
  createTestOrganization,
  createTestUser,
  linkChatIdentityInGraph,
} from '../../setup/test-fixtures';
import { TestWorkspace } from '../../setup/test-mcp-client';

const COLLIDING_SLACK_USER_ID = 'U_COLLIDE';

/** Link a Slack (team, user) → Lobu user, as Slack sign-in does. */
async function linkSlackIdentity(opts: {
  organizationId: string;
  teamId: string;
  platformUserId: string;
  lobuUserId: string;
}): Promise<void> {
  await linkChatIdentityInGraph({
    organizationId: opts.organizationId,
    platform: "slack",
    userId: opts.lobuUserId,
    teamId: opts.teamId,
    platformUserId: opts.platformUserId,
  });
}

/** Deliver one notification (events row + notification_targets row) to a user. */
async function seedNotification(opts: {
  organizationId: string;
  userId: string;
  title: string;
  resourceUrl: string;
}): Promise<void> {
  const sql = getTestDb();
  const event = await createTestEvent({
    organization_id: opts.organizationId,
    title: opts.title,
    content: opts.title,
    metadata: { resource_url: opts.resourceUrl },
  });
  await sql`
    INSERT INTO notification_targets (event_id, user_id, delivered_at, read_at)
    VALUES (${event.id}, ${opts.userId}, now(), NULL)
  `;
}

/**
 * Seed a self-contained workspace identity: an org (with a known slug), a Lobu
 * user that owns it, the Slack identity link for `teamId`, and one unread
 * notification. Returns the data the assertions check against.
 */
async function seedWorkspaceUser(opts: {
  teamId: string;
  orgSlug: string;
  notifTitle: string;
  resourceUrl: string;
}): Promise<{ userId: string; orgSlug: string; notifTitle: string }> {
  const org = await createTestOrganization({ slug: opts.orgSlug });
  const user = await createTestUser();
  await addUserToOrganization(user.id, org.id, 'owner');
  await linkSlackIdentity({
    organizationId: org.id,
    teamId: opts.teamId,
    platformUserId: COLLIDING_SLACK_USER_ID,
    lobuUserId: user.id,
  });
  await seedNotification({
    organizationId: org.id,
    userId: user.id,
    title: opts.notifTitle,
    resourceUrl: opts.resourceUrl,
  });
  return { userId: user.id, orgSlug: org.slug, notifTitle: opts.notifTitle };
}

describe('resolveSlackHomeUserInbox team_id scoping (cross-workspace isolation)', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('resolves only the scoped workspace user when platform_user_id collides across workspaces', async () => {
    // Two DIFFERENT Lobu users in two DIFFERENT Slack workspaces, sharing the
    // SAME Slack user id 'U_COLLIDE'.
    const a = await seedWorkspaceUser({
      teamId: 'T_AAA',
      orgSlug: 'workspace-a',
      notifTitle: 'A-notif',
      resourceUrl: '/workspace-a/items/1',
    });
    const b = await seedWorkspaceUser({
      teamId: 'T_BBB',
      orgSlug: 'workspace-b',
      notifTitle: 'B-notif',
      resourceUrl: '/workspace-b/items/1',
    });

    // T_AAA → user A's inbox, and NEVER user B's data.
    const inboxA = await resolveSlackHomeUserInbox(COLLIDING_SLACK_USER_ID, 'T_AAA');
    expect(inboxA).not.toBeNull();
    expect(inboxA!.orgSlug).toBe(a.orgSlug);
    expect(inboxA!.items.map((i) => i.title)).toEqual(['A-notif']);
    expect(inboxA!.unreadCount).toBe(1);
    // The collision-safety assertion that nails the bug: user B must not leak in.
    expect(inboxA!.orgSlug).not.toBe(b.orgSlug);
    expect(inboxA!.items.map((i) => i.title)).not.toContain('B-notif');

    // T_BBB → user B's inbox, symmetrically isolated.
    const inboxB = await resolveSlackHomeUserInbox(COLLIDING_SLACK_USER_ID, 'T_BBB');
    expect(inboxB).not.toBeNull();
    expect(inboxB!.orgSlug).toBe(b.orgSlug);
    expect(inboxB!.items.map((i) => i.title)).toEqual(['B-notif']);
    expect(inboxB!.items.map((i) => i.title)).not.toContain('A-notif');
  });

  it('returns null when no identity matches the (team_id, user) pair', async () => {
    await seedWorkspaceUser({
      teamId: 'T_AAA',
      orgSlug: 'workspace-a',
      notifTitle: 'A-notif',
      resourceUrl: '/workspace-a/items/1',
    });
    // Right Slack user, wrong workspace → no linked identity → setup prompt.
    const inbox = await resolveSlackHomeUserInbox(COLLIDING_SLACK_USER_ID, 'T_NONEXISTENT');
    expect(inbox).toBeNull();
  });

  it('counts addressed invitations before membership while excluding notices from a departed workspace', async () => {
    const { userId } = await seedWorkspaceUser({
      teamId: 'T_AAA',
      orgSlug: 'workspace-home',
      notifTitle: 'Home notice',
      resourceUrl: '/workspace-home/items/1',
    });
    const inviting = await createTestOrganization({ slug: 'workspace-inviting' });
    await notifyInvitationReceived({
      orgId: inviting.id,
      orgName: inviting.name,
      userId,
      invitationId: 'inv-home-inbox',
    });
    const otherUser = await createTestUser();
    await notifyInvitationReceived({
      orgId: inviting.id,
      orgName: inviting.name,
      userId: otherUser.id,
      invitationId: 'inv-other-user',
    });

    const departed = await createTestOrganization({ slug: 'workspace-departed' });
    await addUserToOrganization(userId, departed.id, 'member');
    await seedNotification({
      organizationId: departed.id,
      userId,
      title: 'Departed workspace notice',
      resourceUrl: '/workspace-departed/items/1',
    });
    await getTestDb()`DELETE FROM "member" WHERE "organizationId" = ${departed.id} AND "userId" = ${userId}`;

    expect(await getUnreadCount(departed.id, userId)).toBe(0);
    expect(await getUnreadCount(inviting.id, userId)).toBe(1);
    // The workspace listing returns what its count counts, unread-only or not.
    for (const unreadOnly of [false, true]) {
      expect((await listNotifications({ organizationId: departed.id, userId, unreadOnly })).notifications).toEqual([]);
      expect((await listNotifications({ organizationId: inviting.id, userId, unreadOnly })).notifications)
        .toEqual([expect.objectContaining({ resource_url: '/auth/accept-invitation?invitationId=inv-home-inbox' })]);
    }
    expect((await listNotifications({ organizationId: departed.id, userId, attentionOnly: true })).notifications).toEqual([]);
    expect((await listNotifications({ organizationId: inviting.id, userId, attentionOnly: true })).notifications)
      .toEqual([expect.objectContaining({ resource_url: '/auth/accept-invitation?invitationId=inv-home-inbox' })]);
    const inbox = await resolveSlackHomeUserInbox(COLLIDING_SLACK_USER_ID, 'T_AAA');
    expect(inbox).not.toBeNull();
    expect(inbox!.unreadCount).toBe(2);
    expect(inbox!.items).toContainEqual(expect.objectContaining({
      url: '/auth/accept-invitation?invitationId=inv-home-inbox',
      isRead: false,
    }));
    expect(inbox!.items.map((item) => item.url)).not.toContain('/auth/accept-invitation?invitationId=inv-other-user');
    // The listing agrees with the count: the departed workspace's notice is gone from both.
    expect(inbox!.items.map((item) => item.url)).not.toContain('/workspace-departed/items/1');

    expect(await markAllAsRead(inviting.id, userId)).toBe(1);
    expect(await getUnreadCount(inviting.id, userId)).toBe(0);
    expect((await resolveSlackHomeUserInbox(COLLIDING_SLACK_USER_ID, 'T_AAA'))!.unreadCount).toBe(1);
  });
});

describe('resolveSlackHomeContext > workspace-identity audit rows', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('excludes workspace audit rows from recent and capturedToday', async () => {
    // App Home is org-scoped for any linked Slack user, so owner/admin-only
    // workspace-identity audit rows must never surface there.
    const org = await createTestOrganization({ name: 'Slack Home Audit Org' });
    const normalTitle = `normal-home-event-${Date.now()}`;

    const empty = await resolveSlackHomeContext(org.id);
    expect(empty).not.toBeNull();
    expect(empty!.capturedToday).toBe(0);
    expect(empty!.recent).toHaveLength(0);

    await createTestEvent({ organization_id: org.id, content: normalTitle, title: normalTitle });
    const withNormal = await resolveSlackHomeContext(org.id);
    expect(withNormal!.capturedToday).toBe(1);
    expect(withNormal!.recent.some((r) => r.title.includes(normalTitle.slice(0, 20)))).toBe(true);

    // Fails closed if the exclusion predicate is dropped.
    await createTestEvent({
      organization_id: org.id,
      content: 'workspace audit lifecycle row',
      title: 'Member "secret" added',
      semantic_type: 'change',
      metadata: {
        category: 'workspace',
        _lobu_workspace_audit: true,
        resource_kind: 'member',
        op: 'created',
      },
    });
    const withAudit = await resolveSlackHomeContext(org.id);
    expect(withAudit!.capturedToday).toBe(1);
    expect(withAudit!.recent.some((r) => r.title.includes('secret'))).toBe(false);
    expect(withAudit!.recent.some((r) => r.title.includes(normalTitle.slice(0, 20)))).toBe(true);
  });

  it('publishes no notification, change log or tool-call row to an unlinked Slack user', async () => {
    const ws = await TestWorkspace.create({ name: 'Slack Home Trail Org' });
    await createTestConnectorDefinition({ key: 'test.mailbox', name: 'Mailbox', organization_id: ws.org.id });
    await ws.owner.connections.create({
      connector_key: 'test.mailbox', display_name: 'Therapy notes',
    } as never);
    await createNotificationForUsers([ws.users.member.id], {
      organizationId: ws.org.id, type: 'generic', title: 'Payroll failed for one person', body: 'Details',
    });
    await createTestEvent({
      organization_id: ws.org.id, title: 'read_knowledge completed', content: 'call',
      semantic_type: 'audit', origin_type: 'tool_invocation',
    });
    await createTestEvent({ organization_id: ws.org.id, title: 'Shared price list', content: 'Prices' });

    const published: unknown[] = [];
    let opened: (event: { userId: string }) => Promise<void> = async () => {};
    registerSlackAppHome(
      { onAppHomeOpened: (handler: typeof opened) => { opened = handler; } },
      { id: 'home', platform: 'slack', organizationId: ws.org.id, settings: {}, metadata: { teamId: 'T_HOME' } } as never,
      {
        adapter: { publishHomeView: async (_userId: string, view: unknown) => { published.push(view); } },
        resolveHomeContext: resolveSlackHomeContext,
        resolveUserInbox: async () => null,
      } as never
    );
    await opened({ userId: 'U_UNLINKED' });
    const view = JSON.stringify(published);
    expect(view).toContain('Shared price list');
    expect(view).not.toMatch(/Payroll|Therapy|read_knowledge/);
    // The count prints no content and still covers every row captured today.
    expect((await resolveSlackHomeContext(ws.org.id))!.capturedToday).toBeGreaterThan(3);
  });
});
