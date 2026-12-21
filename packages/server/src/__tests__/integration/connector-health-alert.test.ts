/**
 * connector-health alerter — integration test against real Postgres.
 *
 * Seeds five active connections in one org:
 *   1. all-feeds-failing (every non-deleted feed last_sync_status='failed')
 *   2. zero-feeds (active connection, no non-deleted feeds, past grace age)
 *   3. healthy (one feed syncing, one PERSISTENTLY failing — 1 of 2 expected
 *      feeds, i.e. exactly degradedFailingRatio; stays healthy only because of
 *      the min-expected-feeds floor)
 *   4. deliberately-paused (paused feed, consecutive_failures=0, past success)
 *   5. degraded (majority of feeds auto-paused BECAUSE they failed, one
 *      survivor still syncing — the prod LinkedIn shape)
 *
 * Asserts the check flags (1), (2) and (5), leaves (3) and (4) alone, and
 * alerts on the transition into unhealthy — not on every run. Later tests pin
 * the degraded rule's two independent guards: the operator-paused DENOMINATOR,
 * and the min-expected-feeds FLOOR (2-feed quiet vs 3-feed alerting at the
 * same ratio).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_CONNECTOR_HEALTH_CONFIG,
  runConnectorHealthCheck,
  type UnhealthyReason,
} from '../../connectors/connector-health';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import {
  createTestConnectorDefinition,
  createTestOrganization,
  createTestUser,
} from '../setup/test-fixtures';

const cfg = DEFAULT_CONNECTOR_HEALTH_CONFIG;
// Created comfortably outside every connection-age grace window.
const OLD = new Date(
  Date.now() -
    (Math.max(cfg.minConnectionAgeHours, cfg.zeroFeedsGraceHours) + 24) * 60 * 60 * 1000,
);

interface SeededConn {
  id: number;
}

async function seedConnection(opts: {
  orgId: string;
  userId: string;
  connectorKey: string;
  slug: string;
  createdAt: Date;
  deviceWorkerId?: string | null;
  authProfileId?: number | null;
  credentialMode?: 'managed' | 'byo' | null;
  consentOnly?: boolean;
  /** Raw config, for shapes consentOnly cannot express (a non-boolean value). */
  config?: Record<string, unknown>;
}): Promise<SeededConn> {
  const sql = getTestDb();
  const [row] = await sql`
    INSERT INTO connections (
      organization_id, connector_key, slug, display_name, status,
      created_by, visibility, created_at, updated_at,
      device_worker_id, auth_profile_id, credential_mode, config
    ) VALUES (
      ${opts.orgId}, ${opts.connectorKey}, ${opts.slug},
      ${`Conn ${opts.slug}`}, 'active', ${opts.userId}, 'org',
      ${opts.createdAt}, ${opts.createdAt},
      ${opts.deviceWorkerId ?? null}, ${opts.authProfileId ?? null},
      ${opts.credentialMode ?? null},
      ${
        opts.config
          ? sql.json(opts.config)
          : opts.consentOnly
            ? sql.json({ consent_only: true })
            : null
      }
    )
    RETURNING id
  `;
  return { id: Number(row.id) };
}

/** A paired device worker whose last poll was `lastSeenAt`. */
async function seedDeviceWorker(opts: {
  orgId: string;
  userId: string;
  workerId: string;
  lastSeenAt: Date;
}): Promise<string> {
  const sql = getTestDb();
  const [row] = await sql`
    INSERT INTO device_workers (
      user_id, worker_id, platform, organization_id, last_seen_at
    ) VALUES (
      ${opts.userId}, ${opts.workerId}, 'macos', ${opts.orgId}, ${opts.lastSeenAt}
    )
    RETURNING id
  `;
  return String(row.id);
}

async function seedAuthProfile(opts: {
  orgId: string;
  slug: string;
  status: string;
}): Promise<number> {
  const sql = getTestDb();
  const [row] = await sql`
    INSERT INTO auth_profiles (
      organization_id, slug, display_name, profile_kind, status
    ) VALUES (
      ${opts.orgId}, ${opts.slug}, ${opts.slug}, 'browser_session', ${opts.status}
    )
    RETURNING id
  `;
  return Number(row.id);
}

async function seedFeed(opts: {
  orgId: string;
  connectionId: number;
  feedKey: string;
  status?: string;
  store?: 'events' | 'channel_messages';
  lastSyncStatus?: string | null;
  lastSyncAt?: Date | null;
  consecutiveFailures?: number;
  lastError?: string | null;
  deletedAt?: Date | null;
  pinnedVersion?: string | null;
  schedule?: string | null;
  nextRunAt?: Date | null;
}): Promise<void> {
  const sql = getTestDb();
  await sql`
    INSERT INTO feeds (
      organization_id, connection_id, feed_key, status, config,
      last_sync_status, last_sync_at, consecutive_failures, last_error,
      deleted_at, pinned_version, schedule, next_run_at, created_at, updated_at
    ) VALUES (
      ${opts.orgId}, ${opts.connectionId}, ${opts.feedKey},
      ${opts.status ?? 'active'}, ${sql.json({ store: opts.store ?? 'events' })},
      ${opts.lastSyncStatus ?? null}, ${opts.lastSyncAt ?? null},
      ${opts.consecutiveFailures ?? 0}, ${opts.lastError ?? null},
      ${opts.deletedAt ?? null}, ${opts.pinnedVersion ?? null},
      ${opts.schedule ?? null}, ${opts.nextRunAt ?? null}, NOW(), NOW()
    )
  `;
}

describe('connector-health alerter', () => {
  let orgId: string;
  let userId: string;
  let allFailingId: number;
  let zeroFeedsId: number;
  let healthyId: number;
  let pausedId: number;
  let degradedId: number;

  beforeAll(async () => {
    await cleanupTestDatabase();
    const org = await createTestOrganization({ name: 'Connector Health Org' });
    orgId = org.id;
    const user = await createTestUser({ email: 'health-owner@test.com' });
    userId = user.id;

    const syncFeeds = (keys: string[]) =>
      Object.fromEntries(keys.map((key) => [key, { key, operations: ['sync'] }]));
    const definitions = [
      { key: 'revolut', feeds: syncFeeds(['a', 'b', 'deleted-ok']) },
      {
        key: 'linkedin',
        feeds: syncFeeds([
          'posts',
          'gone',
          ...Array.from({ length: 10 }, (_, index) => `dead-${index}`),
          'home_feed',
        ]),
      },
      { key: 'github', feeds: syncFeeds(['a', 'b']) },
      { key: 'gmail', feeds: syncFeeds(['a']) },
      {
        key: 'notion',
        feeds: syncFeeds([
          ...Array.from({ length: 8 }, (_, index) => `off-${index}`),
          'on-a', 'on-b', 'broken-a', 'broken-b', 'broken-c',
          'bad', 'good', 'bad-a', 'bad-b', 'a', 'b',
        ]),
      },
      { key: 'apple.reminders', feeds: syncFeeds(['reminders', 'a']) },
      { key: 'apple.photos', feeds: syncFeeds(['photos']) },
      { key: 'spotify', feeds: syncFeeds(['a']) },
    ];
    for (const definition of definitions) {
      await createTestConnectorDefinition({
        key: definition.key,
        name: definition.key,
        organization_id: orgId,
        feeds_schema: definition.feeds,
      });
    }
    await createTestConnectorDefinition({
      key: 'slack',
      name: 'Slack',
      organization_id: orgId,
      feeds_schema: {
        '#general': { key: '#general', operations: [] },
        '#random': { key: '#random', operations: [] },
        files: { key: 'files', operations: ['sync'] },
      },
    });
    await createTestConnectorDefinition({
      key: 'postgres',
      name: 'Postgres',
      organization_id: orgId,
      feeds_schema: { live_query: { key: 'live_query', operations: ['read'] } },
    });
    await createTestConnectorDefinition({
      key: 'market.quotes',
      name: 'Market Quotes',
      organization_id: orgId,
      feeds_schema: {},
    });
    await createTestConnectorDefinition({
      key: 'health.source-only',
      name: 'Source-only Health Fixture',
      organization_id: orgId,
      feeds_schema: { live_query: { key: 'live_query', operations: ['read'] } },
    });
    await createTestConnectorDefinition({
      key: 'health.user-managed-only',
      name: 'User-managed Health Fixture',
      organization_id: orgId,
      feeds_schema: { folder: { key: 'folder', operations: ['sync'], userManaged: true } },
    });

    // 1. all-feeds-failing: two feeds, both last_sync_status='failed'.
    const allFailing = await seedConnection({
      orgId,
      userId,
      connectorKey: 'revolut',
      slug: 'all-failing',
      createdAt: OLD,
    });
    allFailingId = allFailing.id;
    await seedFeed({
      orgId,
      connectionId: allFailingId,
      feedKey: 'a',
      lastSyncStatus: 'failed',
      consecutiveFailures: 5,
      lastError: 'Authentication failed — cookies may be expired',
      lastSyncAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
    });
    await seedFeed({
      orgId,
      connectionId: allFailingId,
      feedKey: 'b',
      lastSyncStatus: 'failed',
      consecutiveFailures: 4,
      lastError: 'Revolut session needs sign-in',
    });
    // A deleted feed that once succeeded must NOT rescue the connection.
    await seedFeed({
      orgId,
      connectionId: allFailingId,
      feedKey: 'deleted-ok',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
      deletedAt: new Date(),
    });

    // 2. zero-feeds: active connection with no non-deleted feeds.
    const zeroFeeds = await seedConnection({
      orgId,
      userId,
      connectorKey: 'linkedin',
      slug: 'zero-feeds',
      createdAt: OLD,
    });
    zeroFeedsId = zeroFeeds.id;
    // Only a deleted feed — counts as zero live feeds.
    await seedFeed({
      orgId,
      connectionId: zeroFeedsId,
      feedKey: 'gone',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
      deletedAt: new Date(),
    });

    // 3. healthy: a feed that synced successfully today.
    const healthy = await seedConnection({
      orgId,
      userId,
      connectorKey: 'github',
      slug: 'healthy',
      createdAt: OLD,
    });
    healthyId = healthy.id;
    await seedFeed({
      orgId,
      connectionId: healthyId,
      feedKey: 'a',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
      consecutiveFailures: 0,
    });
    // A second feed that is PERSISTENTLY failing (consecutive_failures at the
    // failure threshold, not a single blip). This is 1 of 2 expected feeds =
    // exactly degradedFailingRatio, so only the min-expected-feeds floor keeps
    // this connection healthy. Seeding it below the threshold (the original
    // cf=1) would never exercise that boundary at all.
    await seedFeed({
      orgId,
      connectionId: healthyId,
      feedKey: 'b',
      lastSyncStatus: 'failed',
      consecutiveFailures: cfg.failureThreshold,
    });

    // 4. deliberately-paused: only a paused, never-failing feed with a past
    //    success. Operator intent — must not be flagged.
    const paused = await seedConnection({
      orgId,
      userId,
      connectorKey: 'gmail',
      slug: 'paused',
      createdAt: OLD,
    });
    pausedId = paused.id;
    await seedFeed({
      orgId,
      connectionId: pausedId,
      feedKey: 'a',
      status: 'paused',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      consecutiveFailures: 0,
    });

    // 5. degraded: the prod LinkedIn (connection 412) shape. 11 feeds, 10 of
    //    which are AUTO-paused because they kept failing (status='paused' with
    //    consecutive_failures 9-10, last_error='worker_claim_timeout', dark for
    //    11 days). One surviving feed still syncs, so the connection is neither
    //    all-feeds-failing nor stale-by-newest-sync — yet it is plainly sick.
    const degraded = await seedConnection({
      orgId,
      userId,
      connectorKey: 'linkedin',
      slug: 'degraded',
      createdAt: OLD,
    });
    degradedId = degraded.id;
    const elevenDaysAgo = new Date(Date.now() - 11 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 10; i++) {
      await seedFeed({
        orgId,
        connectionId: degradedId,
        feedKey: `dead-${i}`,
        status: 'paused',
        lastSyncStatus: 'failed',
        lastSyncAt: elevenDaysAgo,
        consecutiveFailures: i < 2 ? 10 : 9,
        lastError: 'worker_claim_timeout',
      });
    }
    // The single survivor that masks the other ten.
    await seedFeed({
      orgId,
      connectionId: degradedId,
      feedKey: 'home_feed',
      status: 'active',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
      consecutiveFailures: 0,
    });
  });

  afterAll(async () => {
    await cleanupTestDatabase();
  });

  function reasonFor(
    details: Awaited<ReturnType<typeof runConnectorHealthCheck>>['details'],
    id: number
  ): UnhealthyReason | undefined {
    return details.find((d) => d.connectionId === id)?.reason;
  }

  it('flags only the unhealthy connections and alerts on the transition', async () => {
    const first = await runConnectorHealthCheck();

    const flagged = new Set(first.details.map((d) => d.connectionId));
    expect(flagged.has(allFailingId)).toBe(true);
    expect(flagged.has(zeroFeedsId)).toBe(true);
    expect(flagged.has(healthyId)).toBe(false);
    expect(flagged.has(pausedId)).toBe(false);

    expect(reasonFor(first.details, allFailingId)).toBe('all_feeds_failing');
    expect(reasonFor(first.details, zeroFeedsId)).toBe('zero_feeds');

    // First run is the transition → all three alerts fire.
    expect(first.unhealthy).toBe(3);
    expect(first.newlyAlerted).toBe(3);

    // The marker was persisted for the flagged connections only.
    const sql = getTestDb();
    const marked = (await sql`
      SELECT id FROM connections
      WHERE unhealthy_alerted_at IS NOT NULL
      ORDER BY id
    `) as unknown as Array<{ id: string }>;
    expect(marked.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual(
      [allFailingId, zeroFeedsId, degradedId].sort((a, b) => a - b)
    );
  });

  // DEFECT A: a single surviving feed used to mask ten dead ones. Prod
  // LinkedIn connection 412 reported fully healthy while 10 of its 11 feeds
  // had been auto-paused at consecutive_failures 9-10 for 11 days.
  it('flags a connection whose feeds are mostly auto-paused failures', async () => {
    const first = await runConnectorHealthCheck();
    expect(reasonFor(first.details, degradedId)).toBe('feeds_degraded');

    const detail = first.details.find((d) => d.connectionId === degradedId);
    expect(detail?.feedCount).toBe(11);
    expect(detail?.failingFeedCount).toBe(10);
  });

  it('does not re-alert on the next run while still unhealthy', async () => {
    const second = await runConnectorHealthCheck();
    // Still detected as unhealthy...
    expect(second.unhealthy).toBe(3);
    // ...but no new alert fires (transition already claimed).
    expect(second.newlyAlerted).toBe(0);
    expect(second.recovered).toBe(0);
  });

  it('re-arms and re-alerts after recovery', async () => {
    const sql = getTestDb();
    // Recover the all-failing connection: its feeds now succeed.
    await sql`
      UPDATE feeds
      SET last_sync_status = 'success',
          last_sync_at = NOW(),
          consecutive_failures = 0
      WHERE connection_id = ${allFailingId} AND deleted_at IS NULL
    `;

    const afterRecovery = await runConnectorHealthCheck();
    expect(afterRecovery.recovered).toBe(1);
    // Marker cleared.
    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${allFailingId}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();

    // Break it again → alert re-fires (transition NULL→set once more).
    await sql`
      UPDATE feeds
      SET last_sync_status = 'failed', consecutive_failures = 6
      WHERE connection_id = ${allFailingId} AND deleted_at IS NULL
    `;
    const broken = await runConnectorHealthCheck();
    expect(broken.newlyAlerted).toBe(1);
    expect(reasonFor(broken.details, allFailingId)).toBe('all_feeds_failing');
  });

  // The crux of the degraded rule: an operator pausing most of a connection's
  // feeds is intent, NOT a failure. Only feeds paused *because they failed*
  // (consecutive_failures > 0) count toward degradation.
  it.each([
    { slug: 'recent-success-in-flight', days: 1, failures: 0, terminal: 'completed', reason: null },
    { slug: 'recent-failure-in-flight', days: 1, failures: 1, terminal: 'failed', reason: 'no_recent_sync' },
    { slug: 'resumed-failure-in-flight', days: 1, failures: 0, terminal: 'failed', reason: 'no_recent_sync' },
    { slug: 'old-success-in-flight', days: 9, failures: 0, terminal: 'completed', reason: 'no_recent_sync' },
  ] as const)('preserves sync freshness while claimed: $slug', async ({ slug, days, failures, terminal, reason }) => {
    const day = 24 * 60 * 60 * 1000;
    const connection = await seedConnection({
      orgId, userId, connectorKey: 'github', slug, createdAt: OLD,
    });
    await seedFeed({
      orgId, connectionId: connection.id, feedKey: 'a', schedule: '0 3 * * *',
      lastSyncStatus: 'success', lastSyncAt: new Date(Date.now() - 9 * day),
    });
    // Claiming a new run changes status to pending and clears last_error,
    // preserving the previous terminal timestamp and failure counter.
    await seedFeed({
      orgId, connectionId: connection.id, feedKey: 'b',
      schedule: '30 */2 * * *', lastSyncStatus: 'pending',
      lastSyncAt: new Date(Date.now() - days * day), consecutiveFailures: failures,
    });
    const sql = getTestDb();
    await sql`
      INSERT INTO runs (organization_id, connection_id, feed_id, run_type, status, completed_at)
      SELECT organization_id, connection_id, id, 'sync', ${terminal}, last_sync_at
      FROM feeds WHERE connection_id = ${connection.id} AND feed_key = 'b'
    `;
    const result = await runConnectorHealthCheck();
    expect(reasonFor(result.details, connection.id) ?? null).toBe(reason);
  });

  // A feed with no cron and no dispatchable webhook syncs once, when its
  // connection is wired, and nothing runs it again. Its old success is not a
  // collector that stopped, so Rule C must not report the connection as stale.
  it('does not call a connection stale on a feed nothing can dispatch again', async () => {
    const connection = await seedConnection({
      orgId, userId, connectorKey: 'spotify', slug: 'wired-once', createdAt: OLD,
    });
    await seedFeed({
      orgId, connectionId: connection.id, feedKey: 'a',
      lastSyncStatus: 'success', lastSyncAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
    });
    const result = await runConnectorHealthCheck();
    expect(reasonFor(result.details, connection.id)).toBeUndefined();
  });

  it('does not flag a connection whose feeds an operator paused cleanly', async () => {
    const sql = getTestDb();
    const operatorPaused = await seedConnection({
      orgId,
      userId,
      connectorKey: 'notion',
      slug: 'operator-paused',
      createdAt: OLD,
    });
    // Eight cleanly-paused feeds (cf=0, no error) — operator intent.
    for (let i = 0; i < 8; i++) {
      await seedFeed({
        orgId,
        connectionId: operatorPaused.id,
        feedKey: `off-${i}`,
        status: 'paused',
        lastSyncStatus: 'success',
        lastSyncAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
        consecutiveFailures: 0,
      });
    }
    // Two feeds are still EXPECTED to run, and both are healthy. The
    // connection is fine, so it must not be flagged.
    for (const key of ['on-a', 'on-b']) {
      await seedFeed({
        orgId,
        connectionId: operatorPaused.id,
        feedKey: key,
        status: 'active',
        lastSyncStatus: 'success',
        lastSyncAt: new Date(),
        consecutiveFailures: 0,
      });
    }

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === operatorPaused.id)).toBe(false);

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${operatorPaused.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  // The mirror of the above, and what actually pins the ratio DENOMINATOR:
  // operator-paused feeds must not dilute a real degradation. Here all three
  // feeds the operator still expects to run are persistently failing (3/3 =
  // 1.0), so the connection is degraded. If the 8 deliberately-paused feeds
  // were counted in the denominator the ratio would be 3/11 = 0.27 and the
  // outage would be missed. Rule A cannot cover this either, since 3 failing
  // !== 11 feeds.
  //
  // The expected set is deliberately 3, not 2: the min-expected-feeds floor
  // applies to this rule too, and a 2-feed expected set would be suppressed by
  // the floor rather than by the denominator logic this test exists to pin.
  it('counts only expected feeds in the degraded ratio, not operator-paused ones', async () => {
    const mostlyOff = await seedConnection({
      orgId,
      userId,
      connectorKey: 'notion',
      slug: 'mostly-off',
      createdAt: OLD,
    });
    for (let i = 0; i < 8; i++) {
      await seedFeed({
        orgId,
        connectionId: mostlyOff.id,
        feedKey: `off-${i}`,
        status: 'paused',
        lastSyncStatus: 'success',
        lastSyncAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
        consecutiveFailures: 0,
      });
    }
    // Keep a recent success on the connection so Rule C cannot be what fires.
    await seedFeed({
      orgId,
      connectionId: mostlyOff.id,
      feedKey: 'broken-a',
      status: 'active',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
      consecutiveFailures: 6,
      lastError: 'worker_claim_timeout',
    });
    await seedFeed({
      orgId,
      connectionId: mostlyOff.id,
      feedKey: 'broken-b',
      status: 'paused',
      lastSyncStatus: 'failed',
      lastSyncAt: new Date(),
      consecutiveFailures: 7,
      lastError: 'worker_claim_timeout',
    });
    await seedFeed({
      orgId,
      connectionId: mostlyOff.id,
      feedKey: 'broken-c',
      status: 'paused',
      lastSyncStatus: 'failed',
      lastSyncAt: new Date(),
      consecutiveFailures: 8,
      lastError: 'worker_claim_timeout',
    });

    const res = await runConnectorHealthCheck();
    // What this pins is that the 8 operator-paused-clean feeds are excluded
    // from the denominator: with them counted, 3 failing of 11 is neither
    // "all feeds" nor past degradedFailingRatio, and the connection would be
    // silently healthy. Excluded, all 3 EXPECTED feeds are failing, so Rule A
    // claims it before the degraded rule is reached — the stronger and more
    // accurate reason, and the one an operator can act on directly.
    expect(reasonFor(res.details, mostlyOff.id)).toBe('all_feeds_failing');
  });

  // Guards the degraded threshold against noise: connection 3 ("healthy") has
  // 2 expected feeds, one of them persistently failing AT the failure
  // threshold. That is 1/2 = exactly degradedFailingRatio, so the ratio alone
  // would fire — only the min-expected-feeds floor keeps it quiet.
  it('does not flag a persistently failing feed on a 2-feed connection', async () => {
    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === healthyId)).toBe(false);
  });

  // The boundary, pinned explicitly and symmetrically. Same ratio (exactly
  // degradedFailingRatio, same persistent failure depth), differing ONLY in the
  // number of expected feeds — 2 stays quiet, 3 alerts. This is the shape a
  // bare `expectedCount > 0` guard gets wrong: it pages an operator for every
  // 2-feed connection with a single bad feed.
  it('does not flag a 2-feed connection with one persistently failing feed', async () => {
    const sql = getTestDb();
    const twoFeed = await seedConnection({
      orgId,
      userId,
      connectorKey: 'notion',
      slug: 'two-feed-boundary',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: twoFeed.id,
      feedKey: 'bad',
      status: 'active',
      lastSyncStatus: 'failed',
      lastSyncAt: new Date(),
      consecutiveFailures: cfg.failureThreshold,
      lastError: 'worker_claim_timeout',
    });
    await seedFeed({
      orgId,
      connectionId: twoFeed.id,
      feedKey: 'good',
      status: 'active',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
      consecutiveFailures: 0,
    });

    const res = await runConnectorHealthCheck();
    // 1 of 2 expected feeds failing IS >= degradedFailingRatio — the floor is
    // the only thing keeping this connection off the alert path.
    expect(1 / 2).toBeGreaterThanOrEqual(cfg.degradedFailingRatio);
    expect(res.details.some((d) => d.connectionId === twoFeed.id)).toBe(false);

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${twoFeed.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  // The seam between Rule A and Rule D. Rule A used to compare failures against
  // ALL feeds while Rule D's floor counts only EXPECTED ones, so a connection
  // could satisfy neither: 2 of 10 failing is not "all feeds", and 2 expected
  // feeds is below the three-feed floor. Every feed the operator still expects
  // is dead and it reported healthy. Both rules now share the same denominator.
  it('flags a connection whose only expected feeds all fail, below the degraded floor', async () => {
    const sql = getTestDb();
    const mostlyPaused = await seedConnection({
      orgId,
      userId,
      connectorKey: 'notion',
      slug: 'paused-plus-all-expected-failing',
      createdAt: OLD,
    });
    // Deliberately switched off by an operator (cf=0) — never a health signal.
    for (let i = 0; i < 8; i++) {
      await seedFeed({
        orgId,
        connectionId: mostlyPaused.id,
        feedKey: `off-${i}`,
        status: 'paused',
        lastSyncStatus: 'success',
        lastSyncAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
        consecutiveFailures: 0,
      });
    }
    // The only two feeds still expected to run, both persistently failing.
    for (const key of ['bad-a', 'bad-b']) {
      await seedFeed({
        orgId,
        connectionId: mostlyPaused.id,
        feedKey: key,
        status: 'active',
        lastSyncStatus: 'failed',
        lastSyncAt: new Date(),
        consecutiveFailures: cfg.failureThreshold,
        lastError: 'worker_claim_timeout',
      });
    }

    const res = await runConnectorHealthCheck();
    // Below the degraded floor, so Rule D cannot be what catches it.
    expect(2).toBeLessThan(cfg.degradedMinExpectedFeeds);
    expect(reasonFor(res.details, mostlyPaused.id)).toBe('all_feeds_failing');

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${mostlyPaused.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).not.toBeNull();
  });

  // Unpinned Rule A must stay sensitive to a SINGLE bad run. Narrowing its numerator to
  // persistent failures (the degraded rule's stricter count) would let a
  // connection whose every expected feed just failed report healthy until the
  // consecutive counters climbed to the threshold — silence during exactly the
  // window where the failure is newest.
  it('flags a connection whose expected feeds all failed once, below the failure threshold', async () => {
    const freshlyBroken = await seedConnection({
      orgId,
      userId,
      connectorKey: 'notion',
      slug: 'fresh-total-failure',
      createdAt: OLD,
    });
    for (const key of ['a', 'b']) {
      await seedFeed({
        orgId,
        connectionId: freshlyBroken.id,
        feedKey: key,
        status: 'active',
        lastSyncStatus: 'failed',
        lastSyncAt: new Date(),
        // One failed run: BELOW failureThreshold, so the persistent-failure
        // count is 0 and only the latest-run half of the predicate catches it.
        consecutiveFailures: 1,
        lastError: 'worker_claim_timeout',
      });
    }

    const res = await runConnectorHealthCheck();
    expect(1).toBeLessThan(cfg.failureThreshold);
    expect(reasonFor(res.details, freshlyBroken.id)).toBe('all_feeds_failing');
  });

  it('flags a 3-feed connection at the degraded ratio', async () => {
    const threeFeed = await seedConnection({
      orgId,
      userId,
      connectorKey: 'notion',
      slug: 'three-feed-boundary',
      createdAt: OLD,
    });
    // 2 of 3 expected feeds persistently failing: the cheapest way to reach
    // degradedFailingRatio once the floor applies, and a real outage.
    for (const key of ['bad-a', 'bad-b']) {
      await seedFeed({
        orgId,
        connectionId: threeFeed.id,
        feedKey: key,
        status: 'active',
        lastSyncStatus: 'failed',
        lastSyncAt: new Date(),
        consecutiveFailures: cfg.failureThreshold,
        lastError: 'worker_claim_timeout',
      });
    }
    // A survivor with a fresh success, so neither Rule A nor Rule C can be
    // what fires — this must be the degraded rule or nothing.
    await seedFeed({
      orgId,
      connectionId: threeFeed.id,
      feedKey: 'good',
      status: 'active',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
      consecutiveFailures: 0,
    });

    const res = await runConnectorHealthCheck();
    expect(reasonFor(res.details, threeFeed.id)).toBe('feeds_degraded');
  });

  // Feeds that can never run a collector sync (chat channels pushed into
  // channel_messages) used to sit in the denominator, so a connection whose
  // ONLY syncing feed was dead reported healthy: 1 failing of 3 is neither
  // "all feeds" nor past the degraded ratio. The channels are not capabilities
  // that can fail — they must not dilute the ones that can.
  it('excludes channel-message feeds from the expected set', async () => {
    const mixed = await seedConnection({
      orgId,
      userId,
      connectorKey: 'slack',
      slug: 'streaming-plus-dead-collector',
      createdAt: OLD,
    });
    for (const key of ['#general', '#random']) {
      await seedFeed({
        orgId,
        connectionId: mixed.id,
        feedKey: key,
        store: 'channel_messages',
        lastSyncStatus: null,
        lastSyncAt: null,
        consecutiveFailures: 0,
        lastError: 'Authentication failed — cookies may be expired',
      });
    }
    await seedFeed({
      orgId,
      connectionId: mixed.id,
      feedKey: 'files',
      lastSyncStatus: 'failed',
      lastSyncAt: new Date(),
      consecutiveFailures: cfg.failureThreshold,
      lastError: 'worker_claim_timeout',
    });

    const res = await runConnectorHealthCheck();
    // 1 of 3 counted feeds is below degradedFailingRatio, so with the channels
    // in the denominator no rule can fire at all.
    expect(1 / 3).toBeLessThan(cfg.degradedFailingRatio);
    expect(reasonFor(res.details, mixed.id)).toBe('all_feeds_failing');
    const detail = res.details.find((d) => d.connectionId === mixed.id);
    // Only the live collector contributes health counts or alert metadata.
    expect(detail?.failingFeedCount).toBe(1);
    expect(detail?.lastError).toBe('worker_claim_timeout');
  });

  // A read-only feed never syncs, so its ancient `last_sync_at` is not evidence
  // that collection stopped. Rule C must ignore it.
  it('does not flag a connection whose only feed is source-readable', async () => {
    const sql = getTestDb();
    const sourceOnly = await seedConnection({
      orgId,
      userId,
      connectorKey: 'postgres',
      slug: 'source-only',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: sourceOnly.id,
      feedKey: 'live_query',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      consecutiveFailures: 0,
    });

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === sourceOnly.id)).toBe(false);

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${sourceOnly.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  it('uses the pinned definition when deciding whether a feed can sync', async () => {
    const sql = getTestDb();
    const connectorKey = 'health.pinned-source-only';
    await createTestConnectorDefinition({
      key: connectorKey,
      name: 'Pinned Source-only Health Fixture v1',
      version: '1.0.0',
      organization_id: orgId,
      feeds_schema: { history: { key: 'history', operations: ['read'] } },
    });
    await sql`
      UPDATE connector_definitions
      SET status = 'archived'
      WHERE organization_id = ${orgId} AND key = ${connectorKey}
    `;
    await createTestConnectorDefinition({
      key: connectorKey,
      name: 'Pinned Source-only Health Fixture v2',
      version: '2.0.0',
      organization_id: orgId,
      feeds_schema: { history: { key: 'history', operations: ['sync'] } },
    });
    const sourceOnly = await seedConnection({
      orgId,
      userId,
      connectorKey,
      slug: 'pinned-source-only',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: sourceOnly.id,
      feedKey: 'history',
      lastSyncStatus: 'failed',
      lastSyncAt: OLD,
      consecutiveFailures: cfg.failureThreshold,
      pinnedVersion: '1.0.0',
    });

    const res = await runConnectorHealthCheck();
    expect(res.details.some((detail) => detail.connectionId === sourceOnly.id)).toBe(false);

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${sourceOnly.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  it('does not apply the zero-feed collector rule to a chat connection', async () => {
    const sql = getTestDb();
    const chat = await seedConnection({
      orgId,
      userId,
      connectorKey: 'slack',
      slug: 'chat-without-channels',
      createdAt: OLD,
      credentialMode: 'managed',
    });
    await sql`
      UPDATE connections SET unhealthy_alerted_at = NOW() WHERE id = ${chat.id}
    `;

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === chat.id)).toBe(false);

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${chat.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  it('does not apply the zero-feed rule when the definition has no automatic feeds', async () => {
    const sql = getTestDb();
    const operationOnly = await seedConnection({
      orgId,
      userId,
      connectorKey: 'market.quotes',
      slug: 'operation-only',
      createdAt: OLD,
    });
    const sourceOnly = await seedConnection({
      orgId,
      userId,
      connectorKey: 'health.source-only',
      slug: 'definition-source-only',
      createdAt: OLD,
    });
    const userManagedOnly = await seedConnection({
      orgId,
      userId,
      connectorKey: 'health.user-managed-only',
      slug: 'definition-user-managed-only',
      createdAt: OLD,
    });
    await sql`
      UPDATE connections
      SET unhealthy_alerted_at = NOW()
      WHERE id IN (${operationOnly.id}, ${sourceOnly.id}, ${userManagedOnly.id})
    `;

    const res = await runConnectorHealthCheck();
    expect(
      res.details.some(
        (detail) =>
          detail.connectionId === operationOnly.id ||
          detail.connectionId === sourceOnly.id ||
          detail.connectionId === userManagedOnly.id,
      ),
    ).toBe(false);

    const rows = (await sql`
      SELECT id, unhealthy_alerted_at
      FROM connections
      WHERE id IN (${operationOnly.id}, ${sourceOnly.id}, ${userManagedOnly.id})
      ORDER BY id
    `) as unknown as Array<{ id: string; unhealthy_alerted_at: Date | null }>;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.unhealthy_alerted_at === null)).toBe(true);
  });

  // A consent-only connection holds an OAuth grant for cloud-delegated token
  // fetch and is FORBIDDEN feeds — the member's data stays on their local
  // instance, and manage_feeds refuses feeds on one outright. Zero feeds is the
  // designed state. Measured on prod 2026-09-15 this rule had flagged all 8
  // active connections of this shape, the oldest since 2026-07-09, and no
  // operator action could ever have cleared them.
  it('does not apply the zero-feed rule to a consent-only connection', async () => {
    const sql = getTestDb();
    const consentOnly = await seedConnection({
      orgId,
      userId,
      connectorKey: 'gmail',
      slug: 'consent-only',
      createdAt: OLD,
      consentOnly: true,
    });

    // Pre-set the marker these rows already carry in prod, so this also pins the
    // self-heal: the scan clears `unhealthy_alerted_at` whenever a connection
    // classifies healthy, which means the 8 live false positives need no manual
    // cleanup — the first scan after this deploys retracts them.
    await sql`
      UPDATE connections SET unhealthy_alerted_at = now() - interval '30 days'
      WHERE id = ${consentOnly.id}
    `;

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === consentOnly.id)).toBe(false);

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${consentOnly.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  it('keeps the zero-feed alert fail-closed when the definition is missing', async () => {
    const missingDefinition = await seedConnection({
      orgId,
      userId,
      connectorKey: 'health.missing-definition',
      slug: 'missing-definition',
      createdAt: OLD,
    });

    const res = await runConnectorHealthCheck();
    expect(reasonFor(res.details, missingDefinition.id)).toBe('zero_feeds');
  });

  it('waits for the zero-feed grace window even after the general minimum age', async () => {
    expect(cfg.zeroFeedsGraceHours).toBeGreaterThan(cfg.minConnectionAgeHours);
    const withinZeroFeedGrace = await seedConnection({
      orgId,
      userId,
      connectorKey: 'linkedin',
      slug: 'within-zero-feed-grace',
      createdAt: new Date(
        Date.now() -
          ((cfg.minConnectionAgeHours + cfg.zeroFeedsGraceHours) / 2) * 60 * 60 * 1000,
      ),
    });

    const res = await runConnectorHealthCheck();
    expect(res.details.some((detail) => detail.connectionId === withinZeroFeedGrace.id)).toBe(
      false,
    );
  });

  // A connection waiting on human sign-in is not an operational incident: the
  // user must act, and the "please sign in" notification already fired from the
  // auth-profile transition in worker-api/run-lifecycle. Paging an operator for
  // it is noise they cannot fix.
  it('does not flag a connection whose auth profile is waiting on sign-in', async () => {
    const sql = getTestDb();
    const profileId = await seedAuthProfile({
      orgId,
      slug: 'needs-signin',
      status: 'pending_auth',
    });
    const needsAuth = await seedConnection({
      orgId,
      userId,
      connectorKey: 'revolut',
      slug: 'needs-auth',
      createdAt: OLD,
      authProfileId: profileId,
    });
    for (const key of ['a', 'b']) {
      await seedFeed({
        orgId,
        connectionId: needsAuth.id,
        feedKey: key,
        lastSyncStatus: 'failed',
        lastSyncAt: new Date(),
        consecutiveFailures: cfg.failureThreshold,
        lastError: 'Authentication failed — cookies may be expired',
      });
    }

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === needsAuth.id)).toBe(false);

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${needsAuth.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  // A connection pinned to a device that stopped polling collects nothing, but
  // its stored sync columns keep whatever they had when the device was last
  // alive. Without device liveness this scan stays blind until the 7-day
  // no_recent_sync rule — and only if the feed ever succeeded.
  it('flags a connection whose pinned device has been silent for days', async () => {
    const day = 24 * 60 * 60 * 1000;
    const deadDevice = await seedDeviceWorker({
      orgId,
      userId,
      workerId: 'worker-gone',
      lastSeenAt: new Date(Date.now() - 5 * day),
    });
    const offline = await seedConnection({
      orgId,
      userId,
      connectorKey: 'apple.reminders',
      slug: 'device-silent',
      createdAt: OLD,
      deviceWorkerId: deadDevice,
    });
    // Clean sync state: succeeded 3 days ago, no failures, and a cron that
    // keeps asking for runs the silent device never picks up. Only the
    // device's silence says this connection is dark.
    await seedFeed({
      orgId,
      connectionId: offline.id,
      feedKey: 'reminders',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(Date.now() - 3 * day),
      consecutiveFailures: 0,
      schedule: '0 * * * *',
    });

    const res = await runConnectorHealthCheck();
    // Rule C cannot be what fires: the last success is well inside noSyncDays.
    expect(3).toBeLessThan(cfg.noSyncDays);
    expect(reasonFor(res.details, offline.id)).toBe('all_feeds_failing');
  });

  describe('device silence on a connection with idle feeds', () => {
    const day = 24 * 60 * 60 * 1000;
    const synced = { lastSyncStatus: 'success', lastSyncAt: new Date(Date.now() - 3 * day) };

    async function seedSilentConnection(slug: string) {
      const device = await seedDeviceWorker({
        orgId,
        userId,
        workerId: `worker-${slug}`,
        lastSeenAt: new Date(Date.now() - 5 * day),
      });
      return seedConnection({
        orgId,
        userId,
        connectorKey: 'apple.reminders',
        slug,
        createdAt: OLD,
        deviceWorkerId: device,
      });
    }

    // A feed with no cron, no webhook and no queued work synced once at
    // auto-wire and nothing runs it again, so its device going silent loses
    // nothing. Paging it told admins "every feed is failing" about laptops
    // that were simply closed.
    it('does not flag a silent device whose feeds nothing runs again', async () => {
      const idle = await seedSilentConnection('device-silent-idle');
      for (const feedKey of ['reminders', 'a']) {
        await seedFeed({ orgId, connectionId: idle.id, feedKey, ...synced });
      }

      const res = await runConnectorHealthCheck();
      expect(reasonFor(res.details, idle.id)).toBeUndefined();
    });

    // One feed waiting on the device makes the connection dark; its idle
    // sibling must not count as a healthy survivor.
    it('flags a silent device when one feed has a cron beside an idle one', async () => {
      const mixed = await seedSilentConnection('device-silent-mixed');
      await seedFeed({
        orgId, connectionId: mixed.id, feedKey: 'reminders', ...synced, schedule: '0 * * * *',
      });
      await seedFeed({ orgId, connectionId: mixed.id, feedKey: 'a', ...synced });

      const res = await runConnectorHealthCheck();
      expect(reasonFor(res.details, mixed.id)).toBe('all_feeds_failing');
    });

    // A retry or a manual/Automation trigger queues work on a feed with no
    // cron; the silent device is what keeps it from running.
    it.each([
      ['a due retry', 'due', 'device-silent-due'],
      ['a pending triggered run', 'run', 'device-silent-run'],
    ] as const)('flags a silent device holding %s on an unscheduled feed', async (_l, queued, slug) => {
      const waiting = await seedSilentConnection(slug);
      await seedFeed({
        orgId, connectionId: waiting.id, feedKey: 'reminders', ...synced,
        nextRunAt: queued === 'due' ? new Date(Date.now() - 60 * 60 * 1000) : null,
      });
      await seedFeed({ orgId, connectionId: waiting.id, feedKey: 'a', ...synced });
      if (queued === 'run') {
        const sql = getTestDb();
        await sql`
          INSERT INTO runs (organization_id, connection_id, feed_id, run_type, status)
          SELECT organization_id, connection_id, id, 'sync', 'pending'
          FROM feeds WHERE connection_id = ${waiting.id} AND feed_key = 'reminders'
        `;
      }

      const res = await runConnectorHealthCheck();
      expect(reasonFor(res.details, waiting.id)).toBe('all_feeds_failing');
    });
  });

  // The guard on the above: this scan runs every 15 minutes, so a device that
  // is briefly unreachable (a closed laptop, a rolling restart) must NOT page
  // an operator. Only silence past `deviceOfflineHours` counts — which is why
  // the dispatch-grade 120s liveness window is deliberately not used here.
  it('does not flag a connection whose device is only briefly offline', async () => {
    const sql = getTestDb();
    const nappingDevice = await seedDeviceWorker({
      orgId,
      userId,
      workerId: 'worker-napping',
      // Well past DEVICE_ONLINE_WINDOW_SECONDS (120s), far short of the alert
      // threshold: the exact window a laptop lid spends closed.
      lastSeenAt: new Date(Date.now() - 30 * 60 * 1000),
    });
    const napping = await seedConnection({
      orgId,
      userId,
      connectorKey: 'apple.photos',
      slug: 'device-napping',
      createdAt: OLD,
      deviceWorkerId: nappingDevice,
    });
    await seedFeed({
      orgId,
      connectionId: napping.id,
      feedKey: 'photos',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(Date.now() - 60 * 60 * 1000),
      consecutiveFailures: 0,
    });

    const res = await runConnectorHealthCheck();
    expect(0.5).toBeLessThan(cfg.deviceOfflineHours);
    expect(res.details.some((d) => d.connectionId === napping.id)).toBe(false);

    const [row] = (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${napping.id}
    `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  it.each([1, 2])('does not page for %i transient device-feed failures', async (failures) => {
    const device = await seedDeviceWorker({
      orgId, userId, workerId: `worker-transient-${failures}`, lastSeenAt: new Date(),
    });
    const connection = await seedConnection({
      orgId, userId, connectorKey: 'apple.reminders',
      slug: `device-transient-${failures}`, createdAt: OLD, deviceWorkerId: device,
    });
    await seedFeed({
      orgId, connectionId: connection.id, feedKey: 'reminders',
      schedule: '*/5 * * * *', lastSyncStatus: 'failed', lastSyncAt: new Date(),
      consecutiveFailures: failures, lastError: 'worker_heartbeat_lost',
    });

    const result = await runConnectorHealthCheck();
    expect(reasonFor(result.details, connection.id)).toBeUndefined();
    const [row] = await getTestDb()`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${connection.id}
    `;
    expect(row.unhealthy_alerted_at).toBeNull();
  });

  it('keeps a persistent device failure episode through claims until a successful sync', async () => {
    const sql = getTestDb();
    const device = await seedDeviceWorker({
      orgId, userId, workerId: 'worker-persistent-failure', lastSeenAt: new Date(),
    });
    const connection = await seedConnection({
      orgId, userId, connectorKey: 'apple.reminders',
      slug: 'device-persistent-failure', createdAt: OLD, deviceWorkerId: device,
    });
    await seedFeed({
      orgId, connectionId: connection.id, feedKey: 'reminders',
      schedule: '*/5 * * * *', lastSyncStatus: 'failed', lastSyncAt: new Date(),
      consecutiveFailures: cfg.failureThreshold, lastError: 'worker_heartbeat_lost',
    });
    const marker = async () => (await sql`
      SELECT unhealthy_alerted_at FROM connections WHERE id = ${connection.id}
    `)[0].unhealthy_alerted_at;

    expect(reasonFor((await runConnectorHealthCheck()).details, connection.id)).toBe(
      'all_feeds_failing',
    );
    const alertedAt = await marker();
    expect(alertedAt).not.toBeNull();

    // poll.ts claims a retry without resetting the failure budget.
    await sql`
      UPDATE feeds SET last_sync_status = 'pending', last_error = NULL
      WHERE connection_id = ${connection.id}
    `;
    const retrying = await runConnectorHealthCheck();
    expect(reasonFor(retrying.details, connection.id)).toBe('all_feeds_failing');
    expect(retrying.newlyAlerted).toBe(0);
    expect(await marker()).toEqual(alertedAt);

    await sql`
      UPDATE feeds SET last_sync_status = 'success', last_sync_at = NOW(),
        consecutive_failures = 0, last_error = NULL
      WHERE connection_id = ${connection.id}
    `;
    const recovered = await runConnectorHealthCheck();
    expect(reasonFor(recovered.details, connection.id)).toBeUndefined();
    expect(await marker()).toBeNull();
  });

  // Device-backed source listeners have no sync lifecycle to reveal an outage.
  describe('live listener on a pinned device', () => {
    const day = 24 * 60 * 60 * 1000;
    const connectorKey = 'health.device-listener';

    beforeAll(async () => {
      await createTestConnectorDefinition({
        key: connectorKey,
        name: 'Device Listener Health Fixture',
        version: '1.0.0',
        organization_id: orgId,
        feeds_schema: {
          incoming: {
            key: 'incoming',
            operations: ['read'],
            webhook: { mode: 'trigger', events: ['message'] },
          },
          archive: { key: 'archive', operations: ['sync'] },
        },
      });
    });

    async function seedListener(slug: string, lastSeenAt: Date, feedStatus = 'active') {
      const device = await seedDeviceWorker({
        orgId,
        userId,
        workerId: `worker-${slug}`,
        lastSeenAt,
      });
      const conn = await seedConnection({
        orgId,
        userId,
        connectorKey,
        slug,
        createdAt: OLD,
        deviceWorkerId: device,
      });
      await seedFeed({
        orgId,
        connectionId: conn.id,
        feedKey: 'incoming',
        status: feedStatus,
      });
      return conn;
    }

    it('flags a listener whose pinned device has been silent for days', async () => {
      const silent = await seedListener('listener-silent', new Date(Date.now() - 5 * day));

      const res = await runConnectorHealthCheck();
      expect(5 * 24).toBeGreaterThan(cfg.deviceOfflineHours);
      expect(reasonFor(res.details, silent.id)).toBe('listener_device_offline');
    });

    // The listener keeps the connection waiting on its device, so an idle sync
    // sibling fails with it instead of hiding the listener's outage.
    it('flags a silent listener beside an idle sync feed', async () => {
      const listener = await seedListener('listener-with-idle', new Date(Date.now() - 5 * day));
      await seedFeed({
        orgId,
        connectionId: listener.id,
        feedKey: 'archive',
        lastSyncStatus: 'success',
        lastSyncAt: new Date(Date.now() - 3 * day),
      });

      const res = await runConnectorHealthCheck();
      expect(reasonFor(res.details, listener.id)).toBe('all_feeds_failing');
    });

    it('does not flag a listener whose device is only briefly offline', async () => {
      const napping = await seedListener('listener-napping', new Date(Date.now() - 30 * 60 * 1000));

      const res = await runConnectorHealthCheck();
      expect(res.details.some((d) => d.connectionId === napping.id)).toBe(false);
    });

    it('does not flag a paused listener on a silent device', async () => {
      const paused = await seedListener(
        'listener-paused',
        new Date(Date.now() - 5 * day),
        'paused',
      );

      const res = await runConnectorHealthCheck();
      expect(res.details.some((d) => d.connectionId === paused.id)).toBe(false);
    });

    it('does not flag a listener waiting on sign-in even when its device is silent', async () => {
      const sql = getTestDb();
      const profileId = await seedAuthProfile({
        orgId,
        slug: 'listener-needs-signin',
        status: 'pending_auth',
      });
      const needsAuth = await seedListener('listener-needs-auth', new Date(Date.now() - 5 * day));
      await sql`
        UPDATE connections SET auth_profile_id = ${profileId} WHERE id = ${needsAuth.id}
      `;

      const res = await runConnectorHealthCheck();
      expect(res.details.some((d) => d.connectionId === needsAuth.id)).toBe(false);
      const [row] = await sql`
        SELECT unhealthy_alerted_at FROM connections WHERE id = ${needsAuth.id}
      `;
      expect(row.unhealthy_alerted_at).toBeNull();
    });
  });

  // DEFECT B control: a connection that is genuinely stale (Rule C) must KEEP
  // its alert, while a healthy connection carrying a leftover marker gets it
  // cleared.
  it('clears a stale marker on a healthy connection but keeps a true positive', async () => {
    const sql = getTestDb();
    const day = 24 * 60 * 60 * 1000;

    // Healthy but carrying a leftover alert.
    const staleMarker = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'stale-marker',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: staleMarker.id,
      feedKey: 'a',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
      consecutiveFailures: 0,
    });

    // Genuinely stale — a scheduled feed whose newest success is older than
    // NO_SYNC_DAYS.
    const trueStale = await seedConnection({
      orgId,
      userId,
      connectorKey: 'apple.reminders',
      slug: 'true-stale',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: trueStale.id,
      feedKey: 'a',
      schedule: '0 * * * *',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(Date.now() - 10 * day),
      consecutiveFailures: 0,
    });

    await sql`
      UPDATE connections SET unhealthy_alerted_at = now() - interval '3 days'
      WHERE id IN (${staleMarker.id}, ${trueStale.id})
    `;

    await runConnectorHealthCheck();

    const rows = (await sql`
      SELECT id, unhealthy_alerted_at FROM connections
      WHERE id IN (${staleMarker.id}, ${trueStale.id})
    `) as unknown as Array<{ id: string; unhealthy_alerted_at: Date | null }>;
    const byId = new Map(rows.map((r) => [Number(r.id), r.unhealthy_alerted_at]));

    expect(byId.get(staleMarker.id)).toBeNull();
    expect(byId.get(trueStale.id)).not.toBeNull();
  });

  // Rule E. Every regression rule above measures a fall from a previous good
  // state, so a connection that never reached one was invisible to all of them:
  // Rule A needs a failure, Rule D needs failures, Rule C needs a past success.
  // A connection whose feeds sit at last_sync_status NULL forever fell straight
  // through to `return null` and was reported healthy indefinitely.
  it('flags a connection whose expected feeds have never once synced', async () => {
    const neverStarted = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'never-started',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: neverStarted.id,
      feedKey: 'a',
      lastSyncStatus: null,
      lastSyncAt: null,
    });

    const res = await runConnectorHealthCheck();
    const detail = res.details.find((d) => d.connectionId === neverStarted.id);
    expect(detail?.reason).toBe('never_collected' satisfies UnhealthyReason);
    expect(detail?.lastSyncAt).toBeNull();
  });

  // connections.config is free-form tenant-written jsonb, and this scan is
  // global: a ::boolean cast on a value like "maybe" would raise and abort the
  // whole run, silencing health alerting for every org from one malformed row
  // in one of them. Seeded as a live shape rather than asserted on the SQL text
  // so the guarantee survives a rewrite of the query.
  it('survives a non-boolean consent_only without aborting the scan', async () => {
    const malformed = await seedConnection({
      orgId,
      userId,
      connectorKey: 'gmail',
      slug: 'consent-only-garbage',
      createdAt: OLD,
      config: { consent_only: 'maybe' },
    });
    await seedFeed({
      orgId,
      connectionId: malformed.id,
      feedKey: 'a',
      lastSyncStatus: null,
      lastSyncAt: null,
    });

    // The scan completes at all, and still reaches its verdict for this row:
    // 'maybe' is not 'true', so the connection is NOT treated as consent-only.
    const res = await runConnectorHealthCheck();
    const detail = res.details.find((d) => d.connectionId === malformed.id);
    expect(detail?.reason).toBe('never_collected' satisfies UnhealthyReason);
  });

  // A sync claim stamps last_sync_status='pending' and leaves last_sync_at
  // alone, so a feed mid-run reports no CURRENT success however long it has
  // been collecting. Keying Rule E on the newest success therefore paged
  // `never_collected` at a connection that had synced an hour earlier — the
  // exact false positive this whole change set out to remove, in the one path
  // that wakes a human.
  it('does not flag a connection whose feed is mid-run', async () => {
    const midRun = await seedConnection({
      orgId,
      userId,
      connectorKey: 'gmail',
      slug: 'mid-run',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: midRun.id,
      feedKey: 'a',
      lastSyncStatus: 'pending',
      lastSyncAt: new Date(Date.now() - 60 * 60 * 1000),
    });

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === midRun.id)).toBe(false);
  });

  // Same root cause, the other shape it produced: a connection that collected
  // for months and is now failing also has no current success. `all_feeds_
  // failing` already describes it, and `never_collected` would be plainly
  // false — measured on prod conn with items_collected > 0 and 27 runs.
  it('does not call a formerly-collecting connection never-collected', async () => {
    const regressed = await seedConnection({
      orgId,
      userId,
      connectorKey: 'notion',
      slug: 'was-collecting-now-failing',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: regressed.id,
      feedKey: 'a',
      lastSyncStatus: 'failed',
      lastSyncAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });

    const res = await runConnectorHealthCheck();
    const detail = res.details.find((d) => d.connectionId === regressed.id);
    expect(detail?.reason).not.toBe('never_collected' satisfies UnhealthyReason);
  });

  // The complement, and the reason the rule is keyed on never-SUCCEEDED rather
  // than never-PRODUCED: a source that legitimately holds nothing (a mailbox
  // label with no mail) syncs cleanly and collects zero forever. That is not an
  // incident, and one successful sync is enough to say so.
  it('does not flag a connection that syncs successfully but collects nothing', async () => {
    const emptySource = await seedConnection({
      orgId,
      userId,
      connectorKey: 'gmail',
      slug: 'empty-but-syncing',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: emptySource.id,
      feedKey: 'a',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(),
    });

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === emptySource.id)).toBe(false);
  });

  // Feed creation is human-paced (measured prod gaps of +11s to +13 days), so a
  // connection made hours ago has legitimately not synced yet. Aged PAST the
  // general minimum so it is this rule's own grace window being pinned, not the
  // shared age floor — same construction as the zero-feed grace test above.
  it('waits out the grace window before calling a connection never-collected', async () => {
    expect(cfg.neverCollectedGraceHours).toBeGreaterThan(cfg.minConnectionAgeHours);
    const fresh = await seedConnection({
      orgId,
      userId,
      connectorKey: 'apple.photos',
      slug: 'never-started-but-fresh',
      createdAt: new Date(
        Date.now() -
          ((cfg.minConnectionAgeHours + cfg.neverCollectedGraceHours) / 2) * 60 * 60 * 1000,
      ),
    });
    await seedFeed({
      orgId,
      connectionId: fresh.id,
      feedKey: 'photos',
      lastSyncStatus: null,
      lastSyncAt: null,
    });

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === fresh.id)).toBe(false);
  });

  // A run that cannot reach its execution dependency (no browser bound, an
  // extension too old, a signed-out site) records only `last_error`: the claim
  // left `last_sync_status='pending'` and the failure budget is deliberately
  // untouched. None of Rules A/C/E can see that row, so a scheduled feed sat
  // in it for weeks while the scan reported healthy.
  it('flags a scheduled feed that keeps being claimed but never finishes', async () => {
    const day = 24 * 60 * 60 * 1000;
    const stalled = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'stalled-dependency',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: stalled.id,
      feedKey: 'a',
      schedule: '*/5 * * * *',
      lastSyncStatus: 'pending',
      lastSyncAt: new Date(Date.now() - 3 * day),
      consecutiveFailures: 0,
      lastError: 'Choose a paired Chrome browser for this connection before running it.',
    });

    const res = await runConnectorHealthCheck();
    // Rule C cannot be what fires: the last finish is inside noSyncDays.
    expect(3).toBeLessThan(cfg.noSyncDays);
    expect(reasonFor(res.details, stalled.id)).toBe('all_feeds_failing');
  });

  // The device-pinned form of the same outage: the device keeps polling, so
  // device liveness says healthy, yet every claimed run fails before it starts.
  it('flags a stalled feed whose pinned device is still polling', async () => {
    const day = 24 * 60 * 60 * 1000;
    const liveDevice = await seedDeviceWorker({
      orgId,
      userId,
      workerId: 'worker-alive-stalled',
      lastSeenAt: new Date(Date.now() - 60 * 1000),
    });
    const stalled = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'stalled-on-live-device',
      createdAt: OLD,
      deviceWorkerId: liveDevice,
    });
    await seedFeed({
      orgId,
      connectionId: stalled.id,
      feedKey: 'a',
      schedule: '*/5 * * * *',
      lastSyncStatus: 'pending',
      lastSyncAt: new Date(Date.now() - day),
      consecutiveFailures: 0,
      lastError: 'Sign in to the provider in the selected browser, then verify this connection again.',
    });

    const res = await runConnectorHealthCheck();
    expect(reasonFor(res.details, stalled.id)).toBe('all_feeds_failing');
  });

  // A closed laptop stops claims too. That is the device-offline rule's call
  // (`deviceOfflineHours`), so an overnight sleep must not read as a stall.
  it('does not call a sleeping device a stalled feed', async () => {
    const hour = 60 * 60 * 1000;
    const sleepingDevice = await seedDeviceWorker({
      orgId,
      userId,
      workerId: 'worker-asleep',
      lastSeenAt: new Date(Date.now() - 10 * hour),
    });
    const asleep = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'device-asleep-overnight',
      createdAt: OLD,
      deviceWorkerId: sleepingDevice,
    });
    await seedFeed({
      orgId,
      connectionId: asleep.id,
      feedKey: 'a',
      schedule: '*/5 * * * *',
      lastSyncStatus: 'pending',
      lastSyncAt: new Date(Date.now() - 10 * hour),
      consecutiveFailures: 0,
      lastError: 'The selected browser is offline.',
    });

    const res = await runConnectorHealthCheck();
    expect(10).toBeGreaterThan(cfg.stallGraceHours);
    expect(10).toBeLessThan(cfg.deviceOfflineHours);
    expect(res.details.some((d) => d.connectionId === asleep.id)).toBe(false);
  });

  it('gives a scheduled feed the stall grace before flagging it', async () => {
    const hour = 60 * 60 * 1000;
    const recent = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'stall-within-grace',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: recent.id,
      feedKey: 'a',
      schedule: '*/5 * * * *',
      lastSyncStatus: 'pending',
      lastSyncAt: new Date(Date.now() - hour),
      consecutiveFailures: 0,
      lastError: 'Choose a paired Chrome browser for this connection before running it.',
    });

    const res = await runConnectorHealthCheck();
    expect(1).toBeLessThan(cfg.stallGraceHours);
    expect(res.details.some((d) => d.connectionId === recent.id)).toBe(false);
  });

  // Resuming a cleanly paused feed leaves its old `last_sync_at` in place until
  // the first run finishes. With no error recorded, that is a feed waiting for
  // its next run, not a stall.
  it('does not call a feed resumed after a clean pause stalled', async () => {
    const day = 24 * 60 * 60 * 1000;
    const resumed = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'resumed-after-pause',
      createdAt: OLD,
    });
    await seedFeed({
      orgId,
      connectionId: resumed.id,
      feedKey: 'a',
      schedule: '*/5 * * * *',
      lastSyncStatus: 'success',
      lastSyncAt: new Date(Date.now() - 3 * day),
      consecutiveFailures: 0,
      lastError: null,
    });

    const res = await runConnectorHealthCheck();
    expect(res.details.some((d) => d.connectionId === resumed.id)).toBe(false);
  });

  // The worker claim stamps `pending` and clears `last_error` on every retry,
  // so a scan landing mid-run cannot tell a stalled feed from a recovered one.
  // It must hold the episode, or the next failed attempt alerts again for the
  // same outage.
  it('holds a stalled episode across a retry claim instead of recovering it', async () => {
    const sql = getTestDb();
    const day = 24 * 60 * 60 * 1000;
    const flapping = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'stalled-across-retries',
      createdAt: OLD,
    });
    const dependencyError = 'Choose a paired Chrome browser for this connection before running it.';
    await seedFeed({
      orgId,
      connectionId: flapping.id,
      feedKey: 'a',
      schedule: '*/5 * * * *',
      lastSyncStatus: 'pending',
      lastSyncAt: new Date(Date.now() - 2 * day),
      consecutiveFailures: 0,
      lastError: dependencyError,
    });
    const marker = async () =>
      ((await sql`
        SELECT unhealthy_alerted_at FROM connections WHERE id = ${flapping.id}
      `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>)[0]
        .unhealthy_alerted_at;

    expect(reasonFor((await runConnectorHealthCheck()).details, flapping.id)).toBe(
      'all_feeds_failing',
    );
    const alertedAt = await marker();
    expect(alertedAt).not.toBeNull();

    // A retry is claimed (poll.ts marked_feed): pending, error cleared.
    await sql`
      UPDATE feeds SET last_sync_status = 'pending', last_error = NULL
      WHERE connection_id = ${flapping.id}
    `;
    await runConnectorHealthCheck();
    expect(await marker()).toEqual(alertedAt);

    // The retry fails on the same dependency: still one episode, no new alert.
    await sql`
      UPDATE feeds SET last_error = ${dependencyError}
      WHERE connection_id = ${flapping.id}
    `;
    await runConnectorHealthCheck();
    expect(await marker()).toEqual(alertedAt);

    // A sync that actually finishes ends the episode.
    await sql`
      UPDATE feeds
      SET last_sync_status = 'success', last_sync_at = NOW(), last_error = NULL
      WHERE connection_id = ${flapping.id}
    `;
    await runConnectorHealthCheck();
    expect(await marker()).toBeNull();
  });

  // A laptop that sleeps through a stalled episode suspends judgment; it is not
  // a recovery. Reconnecting into the same failure must not alert twice.
  it('holds a stalled episode while its pinned device sleeps', async () => {
    const sql = getTestDb();
    const day = 24 * 60 * 60 * 1000;
    const hour = 60 * 60 * 1000;
    const device = await seedDeviceWorker({
      orgId,
      userId,
      workerId: 'worker-sleeps-mid-stall',
      lastSeenAt: new Date(Date.now() - 60 * 1000),
    });
    const conn = await seedConnection({
      orgId,
      userId,
      connectorKey: 'spotify',
      slug: 'stalled-then-asleep',
      createdAt: OLD,
      deviceWorkerId: device,
    });
    const dependencyError = 'Choose a paired Chrome browser for this connection before running it.';
    await seedFeed({
      orgId,
      connectionId: conn.id,
      feedKey: 'a',
      schedule: '*/5 * * * *',
      lastSyncStatus: 'pending',
      lastSyncAt: new Date(Date.now() - 2 * day),
      consecutiveFailures: 0,
      lastError: dependencyError,
    });
    const marker = async () =>
      ((await sql`
        SELECT unhealthy_alerted_at FROM connections WHERE id = ${conn.id}
      `) as unknown as Array<{ unhealthy_alerted_at: Date | null }>)[0]
        .unhealthy_alerted_at;

    expect(reasonFor((await runConnectorHealthCheck()).details, conn.id)).toBe(
      'all_feeds_failing',
    );
    const alertedAt = await marker();
    expect(alertedAt).not.toBeNull();

    // The laptop sleeps for 10 hours: past the stall grace, short of offline.
    await sql`
      UPDATE device_workers SET last_seen_at = ${new Date(Date.now() - 10 * hour)}
      WHERE id = ${device}
    `;
    await runConnectorHealthCheck();
    expect(await marker()).toEqual(alertedAt);

    // It wakes into the same dependency failure: still the same episode.
    await sql`UPDATE device_workers SET last_seen_at = NOW() WHERE id = ${device}`;
    const woke = await runConnectorHealthCheck();
    expect(woke.newlyAlerted).toBe(0);
    expect(await marker()).toEqual(alertedAt);
  });
});
