/**
 * Connector-health alerter.
 *
 * Per-feed hard auto-pause + `feed.auto_paused` covers feeds that keep failing
 * on run. It cannot catch a connector that has silently stopped scheduling
 * runs, an active connection that collects nothing, a whole connection whose
 * every feed is dead, or a connection where most feeds have been auto-paused
 * while one survivor masks them. Those failure modes used to surface to nobody
 * for weeks in prod (expired Revolut sessions, LinkedIn connection 412 dark
 * for 11 days, etc.).
 *
 * This module is a periodic, read-only scan over `connections` + `feeds` that
 * classifies each active connection as healthy or unhealthy by clear rules and
 * emits a structured `logger.error` for each NEWLY-unhealthy connection, which
 * lands in the hosted log pipeline (ClickHouse). Because no log reaches the org's own
 * admins, the same transition also sends them an in-product notification when
 * a connection that was collecting has stopped.
 *
 * ACL sync failures ride this same path: a connection whose ACL graph is
 * fail-closed (`authz_source_acl_state.freshness_state='failed'` — the ACL sync
 * cannot refresh membership, e.g. a dead token) is classified `acl_failed` and
 * alerts exactly once per episode under the same `unhealthy_alerted_at` claim.
 * The persisted reason (`connections.error_message`, `acl: …`) rides along as
 * `last_error`.
 *
 * Multi-replica safety: registered as a single-claimant scheduled job (one
 * claimant per tick via the runs-queue), AND the per-connection dedupe is
 * Postgres-mediated — `connections.unhealthy_alerted_at` is flipped NULL→now()
 * by an atomic conditional UPDATE, so the alert fires exactly once on the
 * transition into unhealthy (re-armed by a NULL reset on recovery). No per-pod
 * in-memory state is read or mutated across replicas.
 *
 * ## Relationship to `feed-health-semantics`
 *
 * Per-feed `execution_mode` / `attention` are DERIVED by
 * `deriveFeedHealthSemantics` at read time and surfaced by `list_feeds`. This
 * alerter consumes that module for the two classifications that are ground
 * truth on the row — which feeds can run a collector sync at all, and whether
 * the connection is waiting on human sign-in:
 *
 * - **Expected feeds** (the denominator every rule is measured against) are the
 *   feeds whose selected definition declares `sync`, excluding chat feeds
 *   stored in `channel_messages`, operator-paused-clean feeds, and feeds whose
 *   connection is waiting on auth. Counting non-sync feeds as live collector
 *   capabilities dilutes the degraded ratio and distorts `no_recent_sync`.
 * - **`needs_auth` feeds are excluded**: the user must sign in, which is not an
 *   infra incident, and the user-facing notification for that transition
 *   already fires from `worker-api/run-lifecycle` when the browser session goes
 *   unusable. The `needsSignIn` check below still covers the other shape — a
 *   connector that fails with a sign-in code while its auth profile is still
 *   marked active — when the connection has a sign-in to renew, which also
 *   decides the advice the notice gives (see `signInToRenew`).
 * - **Device liveness** is a new failing signal: a connection pinned to a device
 *   worker that has not polled for `deviceOfflineHours` is collecting nothing,
 *   which this scan previously could not see until the 7-day `no_recent_sync`
 *   rule (and only if the feed had ever succeeded). It counts only while the
 *   connection has a feed waiting on that device (see `feedAwaitsDevice`): a
 *   connection whose every feed is idle misses nothing while its device sleeps.
 * - Rule C (`no_recent_sync`) measures the newest successful sync across
 *   EXPECTED feeds only, so a feed that cannot sync can no longer mask a dead
 *   capability, and only across feeds something dispatches again (a cron or a
 *   dispatchable webhook). A feed with neither syncs once, when device
 *   auto-wire stamps `next_run_at`, so its last success only ages.
 *
 * ## Why `execution_mode === 'scheduled'` is NOT the expected predicate
 *
 * `deriveFeedHealthSemantics` calls a sync-capable feed without a cron in
 * `feeds.schedule` `no_schedule`, and that label carries no dispatch meaning.
 * It is tempting to read "no cron" as "human-triggered, so a failure is
 * user-visible and never an unattended incident" — which holds for Midas but
 * does not generalise: measured on prod 2026-08-12, 196 of 215
 * active sync-capable feeds have NO `schedule`, yet many run unattended through
 * other dispatch paths (github `issue_comments`: 4551 sync runs in 14 days with
 * `schedule` and `next_run_at` both NULL; linkedin `home_feed` ~hourly; gmail
 * `threads` ~every 2.6h). Replaying both predicates over that snapshot, gating
 * this scan on `execution_mode === 'scheduled'` drops its coverage from 43
 * connections to 14 and silences the exact shape it exists for (connection 412,
 * 10 of 11 feeds failing) — so `schedule` cannot gate which feeds count here.
 * `schedule` alone therefore cannot be this scan's predicate, and still is not.
 * (`deriveFeedHealthSemantics` used to publish an `incidentEligible` flag built
 * on that same inference. Nothing consumed it and it disagreed with this scan,
 * so it was deleted — the paging decision lives here, in the one place that
 * acts on it.)
 *
 * What HAS changed since that measurement is the signal, not the reasoning.
 * `feeds_schema[key].webhook` positively identifies the event-driven half, so
 * `attention='no_trigger'` can name a feed with no dispatch path at all
 * without inferring intent from a missing cron — see the semantics module's
 * header. It is deliberately NOT excluded from `expected` below; see the note
 * at `classifyFeed` for why that stays a separate, evidence-backed decision.
 */

import { type DbClient, getDb, tsTimeOrNull } from '../db/client';
import {
  notifyBrowserAuthExpired,
  notifyConnectionStoppedCollecting,
} from '../notifications/triggers';
import { emit } from '../events/emitter';
import logger from '../utils/logger';
import { nextRunAt as nextRunAtFromCron } from '../utils/cron';
import { aclConnectionIdSql, isAclErrorMessage } from '../authz/acl-observability';
import { deriveFeedHealthSemantics, feedWebhookDrivenSql, hasNoDispatchPath } from './feed-health-semantics';
import { connectorHasAutoSyncableFeedsSql } from './connection-health-semantics';

/**
 * Did the feed's last failure need a person to sign in, rather than an
 * infra/transport fix (offline device, network, 5xx)? Read off the typed code
 * stored beside `last_error` (`feeds.last_error_code`): signed out, or the
 * source rejected the credential or account it was given. Used to fire a
 * user-facing "needs sign-in" notification on top of the operator alert.
 */
function needsSignIn(code: string | null): boolean {
  return code === 'AUTH_MISSING' || code === 'AUTH_INVALID';
}

/**
 * What a person renews when the source rejects a connection's sign-in: the
 * stored credential it runs with (an API key or account grant, named by its
 * auth profile), or the site session in the paired browser for a connector
 * that collects through one (a live `browser_session` profile is that same
 * session). A connection with neither has nothing to sign in to — a public
 * source answering 401/403 — so its stop is an ordinary one, reported with
 * the source's own error. Null means there is no sign-in to renew.
 */
function signInToRenew(
  rows: FeedHealthRow[]
): { authProfile?: { slug: string; kind: string } } | null {
  const { auth_profile_slug: slug, auth_profile_kind: kind } = rows[0];
  if (slug && kind && kind !== 'browser_session') return { authProfile: { slug, kind } };
  if (kind === 'browser_session' || rows.some((row) => row.connector_uses_browser === true)) {
    return {};
  }
  return null;
}

/**
 * Device-pinned feeds must accumulate this many consecutive failures before
 * paging for sync failures. Unpinned feeds also count a single latest failure.
 * Stalled schedules and long-silent devices remain independent failing signals.
 */
const FAILURE_THRESHOLD = 3;

/**
 * Don't flag a connection until it has had time to do its first sync. A
 * just-created connection with no successful sync yet is not "dying".
 */
const MIN_CONNECTION_AGE_HOURS = 24;

/**
 * An active connection with zero non-deleted feeds older than this is
 * collecting nothing and is flagged. (Consent-only / managed-grant connections
 * legitimately have no feeds, but they are not `status='active'` collectors —
 * see scoping in the query.)
 */
const ZERO_FEEDS_GRACE_HOURS = 48;

/**
 * A connection none of whose expected feeds has EVER synced successfully, older
 * than this, is flagged.
 *
 * This is the hole the other rules cannot see. Every rule above describes a
 * REGRESSION and needs a "before" to measure against: `no_recent_sync`
 * explicitly requires a past success (see {@link NO_SYNC_DAYS}) and
 * `device_stale` requires a non-NULL pin. A connection that never started has
 * no before, so it was invisible to all of them and stayed healthy forever.
 * Measured on prod 2026-09-15 a `whatsapp.web` connection sat `status='active'`
 * with zero runs and no feed; the same shape hides a run that is created but
 * never claimed, which is silent by construction.
 *
 * Rule C dates from a success and this rule from the absence of any finished
 * sync, so neither can claim a connection the other does. A connection whose
 * only successes are on feeds nothing dispatches again is neither's: it is not
 * collecting, but nothing about it stopped.
 *
 * Deliberately NOT keyed on cumulative `feeds.items_collected`, which would also
 * catch "syncs fine, emits nothing". That reads as a defect but is routine — a
 * mailbox label with no mail syncs successfully and collects zero forever — and
 * this path pages a human. Never-succeeded is unambiguous; never-produced is not.
 */
const NEVER_COLLECTED_GRACE_HOURS = 48;

/**
 * A connection that was collecting (at least one feed has a past successful
 * sync) but whose newest successful sync across its expected, dispatchable
 * feeds is older than this is flagged as "stopped collecting".
 */
const NO_SYNC_DAYS = 7;

/**
 * Fraction of the feeds a connection is still expected to run that must be
 * PERSISTENTLY failing before the connection is "degraded" — sick even though
 * at least one feed still works.
 *
 * Why a proportion and not "any failing feed": a single transiently-failing
 * feed alongside nine healthy ones is normal operational noise, and alerting on
 * it would make the signal useless. Why 0.5: a connection collecting less than
 * half of what it is configured to collect is materially broken. Prod LinkedIn
 * connection 412 sat at 10/11 = 0.91 for eleven days while reporting fully
 * healthy.
 *
 * This ratio ALONE is not enough: it is trivially reachable on a tiny
 * connection (1 of 2 expected feeds failing is exactly 0.5 and fires), which
 * would page an operator for a single bad feed. `DEGRADED_MIN_EXPECTED_FEEDS`
 * below is what keeps that quiet — see its docstring.
 */
const DEGRADED_FAILING_RATIO = 0.5;

/**
 * Minimum number of expected feeds (feeds the operator has NOT deliberately
 * paused) a connection must have before the degraded rule may fire at all.
 *
 * A ratio is meaningless at small denominators. With 2 expected feeds, one
 * persistently-failing feed is 1/2 = 0.5 and clears `DEGRADED_FAILING_RATIO`
 * — so without this floor every 2-feed connection with one bad feed pages an
 * operator, which is exactly the alert fatigue the degraded rule exists to
 * avoid. At 3 expected feeds the cheapest way to reach the ratio is 2 of 3
 * feeds persistently failing, which is a real outage rather than one flaky
 * feed.
 *
 * The floor does NOT weaken coverage of the case this rule was built for: prod
 * LinkedIn 412 has 11 expected feeds with 10 failing. And a small connection
 * whose feeds ALL fail is still caught — by Rule A (`all_feeds_failing`), which
 * has no floor. What the floor gives up is exactly one shape: a 1-or-2-feed
 * connection that is partly (not wholly) failing. That is deliberate.
 *
 * Pinned by 'does not flag a 2-feed connection with one persistently failing
 * feed' and 'flags a 3-feed connection at the degraded ratio' in
 * `__tests__/integration/connector-health-alert.test.ts`.
 */
const DEGRADED_MIN_EXPECTED_FEEDS = 3;

/**
 * How long a connection's pinned device worker must have been silent before
 * its feeds count as failing here.
 *
 * This is deliberately NOT `DEVICE_ONLINE_WINDOW_SECONDS` (120s). That window
 * answers "can a dispatch right now be claimed" — the right question for a UI
 * chip or a dispatch guard, and the one `deriveFeedHealthSemantics` answers
 * with `attention='device_offline'`. It is the wrong question for a pager: this
 * scan runs every 15 minutes, so a 120s window would flag every device-pinned
 * connection whose owner closed their laptop, then re-flag on the next sleep.
 * Two days of silence is not a sleeping laptop — it is a device that stopped
 * collecting — and it still detects the outage days before the 7-day
 * `no_recent_sync` rule (which needs a past successful sync to fire at all).
 */
const DEVICE_OFFLINE_HOURS = 48;

/**
 * How long past a scheduled feed's first missed run, with no run FINISHED
 * since, before the feed counts as failing.
 *
 * This is the shape every rule above misses. A run that cannot reach its
 * execution dependency (no browser bound, an extension too old, a signed-out
 * site) records only `last_error` in `completeRun`: the worker claim already
 * stamped `last_sync_status='pending'`, and the failure budget is deliberately
 * untouched so the source is not blamed. Rule A needs `failed` or a failure
 * count, Rule C needs a `success` row to date from, Rule E needs a feed that
 * never finished — so a feed claimed every five minutes and failing every time
 * read as healthy.
 *
 * Keyed on stored columns only: `last_sync_at` (written by both terminal
 * paths and by neither the claim nor the dependency-unavailable branch) against
 * the feed's own cron, and only while `last_error` says the latest attempt
 * ended without finishing. A feed resumed after a clean pause carries an old
 * `last_sync_at` but no error, so it is not a stall before its first run. Six hours tolerates a long backfill or a brief outage;
 * a device that stopped polling is left to {@link DEVICE_OFFLINE_HOURS}.
 */
const STALL_GRACE_HOURS = 6;

export interface ConnectorHealthConfig {
  failureThreshold: number;
  minConnectionAgeHours: number;
  zeroFeedsGraceHours: number;
  neverCollectedGraceHours: number;
  noSyncDays: number;
  degradedFailingRatio: number;
  degradedMinExpectedFeeds: number;
  deviceOfflineHours: number;
  stallGraceHours: number;
}

export const DEFAULT_CONNECTOR_HEALTH_CONFIG: ConnectorHealthConfig = {
  failureThreshold: FAILURE_THRESHOLD,
  minConnectionAgeHours: MIN_CONNECTION_AGE_HOURS,
  zeroFeedsGraceHours: ZERO_FEEDS_GRACE_HOURS,
  neverCollectedGraceHours: NEVER_COLLECTED_GRACE_HOURS,
  noSyncDays: NO_SYNC_DAYS,
  degradedFailingRatio: DEGRADED_FAILING_RATIO,
  degradedMinExpectedFeeds: DEGRADED_MIN_EXPECTED_FEEDS,
  deviceOfflineHours: DEVICE_OFFLINE_HOURS,
  stallGraceHours: STALL_GRACE_HOURS,
};

export type UnhealthyReason =
  | 'all_feeds_failing'
  | 'feeds_degraded'
  | 'zero_feeds'
  | 'never_collected'
  | 'no_recent_sync'
  | 'acl_failed'
  | 'listener_device_offline';

export interface UnhealthyConnection {
  connectionId: number;
  organizationId: string;
  connectorKey: string;
  displayName: string | null;
  reason: UnhealthyReason;
  feedCount: number;
  failingFeedCount: number;
  lastSyncAt: string | null;
  lastError: string | null;
  /** Typed code stored with `lastError` (`feeds.last_error_code`). */
  lastErrorCode: string | null;
}

export interface ConnectorHealthResult {
  scanned: number;
  unhealthy: number;
  /** Connections that transitioned into unhealthy on THIS run (alerts fired). */
  newlyAlerted: number;
  /** Connections that recovered on THIS run (marker re-armed). */
  recovered: number;
  /** Newly-unhealthy connections whose failure was an expired site session,
   * for which a user-facing "needs sign-in" notification was sent. */
  authNotified: number;
  /** Newly-unhealthy connections that had been collecting, for which the
   * org's admins were told it stopped. */
  stoppedNotified: number;
  details: UnhealthyConnection[];
}

interface HealthDeps {
  sql?: DbClient;
  config?: ConnectorHealthConfig;
  now?: () => number;
  /** Injectable for tests; defaults to the real browser-auth-expired trigger. */
  notifyAuthExpired?: typeof notifyBrowserAuthExpired;
  /** Injectable for tests; defaults to the real stopped-collecting trigger. */
  notifyStopped?: typeof notifyConnectionStoppedCollecting;
}

/**
 * Reasons that mean a connection which WAS collecting has stopped, with the
 * copy the org's admins receive. The setup-shaped reasons (`zero_feeds`,
 * `never_collected`) are left out: an abandoned setup is not an outage, and
 * telling an admin about it once per episode would be nagging, not news.
 */
function stoppedCollectingSummary(detail: UnhealthyConnection): string | null {
  switch (detail.reason) {
    case 'all_feeds_failing':
      return 'Every feed on this connection is failing, so nothing new is being collected.';
    case 'feeds_degraded':
      return `${detail.failingFeedCount} of ${detail.feedCount} feeds on this connection keep failing.`;
    case 'no_recent_sync':
      return `No feed on this connection has synced successfully since ${detail.lastSyncAt ?? 'an unknown time'}.`;
    case 'acl_failed':
      return 'Lobu could not refresh who may see this connection\'s data, so access is fenced until it can.';
    case 'listener_device_offline':
      return 'The device this connection listens on has stopped checking in, so incoming messages are not being received.';
    case 'zero_feeds':
    case 'never_collected':
      return null;
  }
}

/**
 * One non-deleted feed of an active connection, joined with every field
 * `deriveFeedHealthSemantics` needs plus the connection-level identifiers. A
 * connection with zero feeds still yields one row (all feed columns NULL) so
 * the `zero_feeds` rule can fire; every connection is otherwise represented by
 * one row per feed.
 */
interface FeedHealthRow {
  connection_id: string;
  organization_id: string;
  connector_key: string;
  display_name: string | null;
  connection_created_at: Date | string;
  connection_status: string | null;
  credential_mode: string | null;
  consent_only: boolean;
  /** Whether the selected definition declares a sync operation that Lobu can
   *  create without user-supplied instance config. A zero-feed row necessarily
   *  selects the active definition. NULL means no selectable definition was
   *  found, preserving the fail-closed zero-feed alert. */
  connector_has_auto_syncable_feeds: boolean | null;
  auth_profile_status: string | null;
  auth_profile_slug: string | null;
  auth_profile_kind: string | null;
  /** The selected definition declares a browser: it collects through the
   *  site session in the paired browser. */
  connector_uses_browser: boolean | null;
  /** Device pinned but silent for longer than `cfg.deviceOfflineHours`, or its
   *  worker row is gone entirely. */
  device_stale: boolean | null;
  /** The feed has work waiting to run: a due time, or a sync run not yet
   *  finished (a manual or Automation trigger inserts a pending run). */
  has_queued_work: boolean;
  device_pinned: boolean;
  /** Pinned device worker's last poll; NULL when unpinned or never seen. */
  device_last_seen_at: Date | string | null;
  feed_id: string | null;
  operations: Array<'sync' | 'read'> | null;
  /** Connector declares a webhook route for this feed key — the dispatch path
   *  that re-arms `next_run_at` without a cron. */
  webhook_driven: boolean | null;
  store: 'events' | 'channel_messages' | null;
  feed_status: string | null;
  schedule: string | null;
  timezone: string | null;
  last_sync_status: string | null;
  last_sync_at: Date | string | null;
  last_sync_succeeded: boolean;
  consecutive_failures: string;
  last_error: string | null;
  last_error_code: string | null;
  acl_state_failed: boolean;
  connection_error_message: string | null;
}

/**
 * The detection query. Read-only. Returns per-feed rows for every active,
 * non-deleted connection past the min-age grace window (one row per feed, or a
 * single null-feed row for a zero-feed connection), so the JS classifier can
 * run `deriveFeedHealthSemantics` per feed and aggregate per connection.
 *
 * Chat connections share the table with collector connections. Their streaming
 * channel feeds are never expected, and a chat connection with no feeds is not
 * a zero-feed collector incident (`credential_mode` is the chat-row marker).
 */
async function loadConnectionHealthRows(
  sql: DbClient,
  cfg: ConnectorHealthConfig
): Promise<FeedHealthRow[]> {
  return (await sql`
    SELECT
      c.id AS connection_id,
      c.organization_id,
      c.connector_key,
      c.display_name,
      c.created_at AS connection_created_at,
      c.status AS connection_status,
      c.credential_mode,
      -- Text comparison, never a ::boolean cast. config is free-form
      -- tenant-written jsonb, so a value like "maybe" or an object would make
      -- the cast raise and abort this whole scan -- which is global, so one
      -- malformed row in one org would silence health alerting for every org.
      -- Every other reader of this key compares text, including the filter
      -- further down this same query.
      COALESCE(c.config ->> 'consent_only' = 'true', false) AS consent_only,
      cd.has_auto_syncable_feeds AS connector_has_auto_syncable_feeds,
      ap.status AS auth_profile_status,
      ap.slug AS auth_profile_slug,
      ap.profile_kind AS auth_profile_kind,
      cd.uses_browser AS connector_uses_browser,
      -- Fails CLOSED on a missing/blank worker row: a connection pinned to a
      -- worker that is no longer there is collecting nothing either. (The FK is
      -- ON DELETE SET NULL and the reaper refuses to delete a worker a live
      -- connection references, so this is a guard, not a live path.)
      (
        c.device_worker_id IS NOT NULL
        AND (
          dw.id IS NULL
          OR dw.last_seen_at IS NULL
          OR dw.last_seen_at < now() - make_interval(hours => ${cfg.deviceOfflineHours})
        )
      ) AS device_stale,
      c.device_worker_id IS NOT NULL AS device_pinned,
      dw.last_seen_at AS device_last_seen_at,
      -- Point lookup per feed on idx_runs_active_sync_per_feed (at most one
      -- active sync run per feed), never a scan of the feed's run history.
      (
        f.next_run_at IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM public.runs r
          WHERE r.feed_id = f.id AND r.run_type = 'sync'
            AND r.status IN ('pending', 'claimed', 'running')
        )
      ) AS has_queued_work,
      f.id AS feed_id,
      cd.feed_operations AS operations,
      cd.feed_webhook_driven AS webhook_driven,
      CASE WHEN f.config ->> 'store' = 'channel_messages' THEN 'channel_messages' ELSE 'events' END AS store,
      f.status AS feed_status,
      f.schedule,
      f.timezone,
      f.last_sync_status,
      f.last_sync_at,
      -- Completion stamps both rows in the same transaction. An exact
      -- terminal-time lookup uses idx_runs_terminal_completed_at and avoids
      -- inferring a success from counters that an operator can reset.
      CASE WHEN f.last_sync_status = 'pending' THEN EXISTS (
        SELECT 1 FROM public.runs r
        WHERE r.completed_at = f.last_sync_at AND r.completed_at IS NOT NULL
          AND r.status = 'completed' AND r.run_type = 'sync'
          AND r.feed_id = f.id AND r.connection_id = c.id
          AND r.organization_id = c.organization_id AND NOT r.dry_run
      ) ELSE false END AS last_sync_succeeded,
      f.consecutive_failures,
      f.last_error,
      f.last_error_code,
      -- Fails CLOSED: the connection's ACL graph is fail-closed. The ACL sync
      -- stamps freshness_state='failed' on authz_source_acl_state when it cannot
      -- refresh membership (dead token, OAuth consent never completed) — a
      -- failure mode with no feed symptom. Select the connection's actual ACL
      -- id shape so a data slug cannot collide with a chat runtime id. The
      -- cleanup migration mirrors this predicate.
      -- Consent-only GITHUB grant-holders are excluded: runGithubAclSyncTick
      -- does not sweep them, so a retained failed row there is frozen history,
      -- not a live refresh failure. The row is deliberately kept -- it is what
      -- keeps any already-synced events fenced -- but it can never clear, so
      -- alerting on it would mark a healthy connection unhealthy forever with
      -- nothing an operator could do about it. Scoped to the one sweep that
      -- actually skips these rows: the Slack tick still sweeps consent-only
      -- connections, so a failure it records IS live and must still alert.
      -- Written as OR/IS DISTINCT FROM rather than NOT(... AND ...): config is
      -- nullable, and NOT (true AND NULL) evaluates to NULL, which would have
      -- dropped the alert for every connection whose config is unset.
      (
        c.connector_key <> 'github'
        OR c.config ->> 'consent_only' IS DISTINCT FROM 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public.authz_source_acl_state a
        WHERE a.organization_id = c.organization_id
          AND a.freshness_state = 'failed'
          AND a.connection_id = ${sql.unsafe(aclConnectionIdSql('c'))}
      ) AS acl_state_failed,
      c.error_message AS connection_error_message
    FROM connections c
    LEFT JOIN feeds f
      ON f.connection_id = c.id
     AND f.deleted_at IS NULL
    LEFT JOIN LATERAL (
      SELECT
        COALESCE(definition.feeds_schema -> f.feed_key -> 'operations', '[]'::jsonb)
          AS feed_operations,
        -- Shared with list_feeds; see feedWebhookDrivenSql for why a bare
        -- IS NOT NULL on the webhook key is not equivalent.
        ${sql.unsafe(feedWebhookDrivenSql('definition', 'f'))} AS feed_webhook_driven,
        ${sql.unsafe(connectorHasAutoSyncableFeedsSql('definition'))} AS has_auto_syncable_feeds,
        definition.browser IS NOT NULL AS uses_browser
      FROM connector_definitions definition
      WHERE definition.key = c.connector_key
        AND definition.organization_id = c.organization_id
        AND (
          (f.pinned_version IS NULL AND definition.status = 'active')
          OR (
            f.pinned_version IS NOT NULL
            AND (definition.version = f.pinned_version OR definition.status = 'active')
          )
        )
      ORDER BY (definition.version = f.pinned_version) DESC,
               (definition.status = 'active') DESC,
               definition.updated_at DESC,
               definition.id DESC
      LIMIT 1
    ) cd ON TRUE
    LEFT JOIN auth_profiles ap ON ap.id = c.auth_profile_id
    LEFT JOIN device_workers dw ON dw.id = c.device_worker_id
    WHERE c.status = 'active'
      AND c.deleted_at IS NULL
      AND c.created_at <= now() - make_interval(hours => ${cfg.minConnectionAgeHours})
    ORDER BY c.id, f.id
  `) as unknown as FeedHealthRow[];
}

/**
 * Per-feed classification consumed by the connection-level rules. WHICH feeds
 * count comes from the shared semantics module — a feed that cannot run a
 * collector sync or whose connection is waiting on
 * sign-in (`needs_auth`) is not a live capability, so it cannot be part of any
 * numerator or denominator here.
 *
 * The numeric failing/persistent thresholds stay alerter-owned. The semantics
 * module collapses operator-pause and auto-pause into a single `paused`
 * attention state, but an auto-paused feed (paused BECAUSE it kept failing) is
 * the SYMPTOM the degraded rule exists to catch, so pause intent is read from
 * the row here rather than from `attention`.
 */
interface ClassifiedFeed {
  /** A live capability: a feed that can actually sync, is not a chat store,
   *  is not operator-paused-clean, and is not waiting on human
   *  sign-in. Only these count toward the expected denominator and Rules A/C. */
  expected: boolean;
  /** Expected feed that is currently failing: an unpinned last attempt failed,
   *  failures reached the threshold, its pinned device has been silent past
   *  `cfg.deviceOfflineHours` while the connection has work waiting on it, OR
   *  its schedule kept running with nothing finishing for
   *  `cfg.stallGraceHours`. */
  failing: boolean;
  /** Expected feed failing PERSISTENTLY (past the failure threshold, on a
   *  long-silent device, or stalled) — the only signal that feeds the degraded ratio, so one
   *  transiently failing feed on a small connection stays quiet. */
  persistent: boolean;
  /** Something runs this feed again on its own: a cron or a dispatchable
   *  webhook. Only these date Rule C, since a feed with neither syncs once at
   *  auto-wire and nothing runs it again. */
  redispatchable: boolean;
  /** Overdue expected feed whose outcome cannot be judged right now (a run
   *  in flight, or its device asleep); it holds an open alert episode instead
   *  of recovering it. */
  holdsEpisode: boolean;
  /** A live listener with usable auth whose device is stale. Read-only feeds
   *  have no sync lifecycle, so `expected` cannot cover this outage. */
  listenerOnStaleDevice: boolean;
}

/**
 * Where this scheduled feed stands against `cfg.stallGraceHours` past its first
 * missed run with nothing finished. See {@link STALL_GRACE_HOURS}.
 *
 * - `stalled` — overdue, and `last_error` says the latest attempt ended
 *   without finishing.
 * - `held` — overdue, but its outcome cannot be judged right now: a run is
 *   claimed (the claim stamps `pending` and clears `last_error` on every
 *   retry), or its pinned device is not polling (nothing can be claimed, and
 *   whether that silence matters is the device-offline rule's decision). Such a
 *   feed must neither raise an alert nor end one, or a retry or a laptop sleep
 *   would recover the episode and the next failure alert again.
 * - `null` — not overdue, or not this rule's to judge.
 *
 * A feed without a cron has no due time to measure from (most sync feeds are
 * dispatched by other paths), and a feed that never finished is Rule E's. A
 * feed resumed after a clean pause keeps its old `last_sync_at` but has no
 * error and is not `pending` until claimed.
 */
function feedStallState(
  row: FeedHealthRow,
  cfg: ConnectorHealthConfig,
  nowMs: number
): 'stalled' | 'held' | null {
  if (!row.schedule) return null;
  const lastFinishedMs = tsTimeOrNull(row.last_sync_at);
  if (lastFinishedMs === undefined) return null;
  const graceMs = cfg.stallGraceHours * 60 * 60 * 1000;
  let firstMissedMs: number;
  try {
    firstMissedMs = new Date(
      nextRunAtFromCron(row.schedule, new Date(lastFinishedMs), row.timezone)
    ).getTime();
  } catch {
    // An unparseable cron never dispatches; that is not this rule's outage.
    return null;
  }
  if (nowMs - firstMissedMs <= graceMs) return null;
  if (row.device_pinned) {
    const seenMs = tsTimeOrNull(row.device_last_seen_at);
    if (seenMs === undefined || nowMs - seenMs > graceMs) return 'held';
  }
  if (row.last_error) return 'stalled';
  return row.last_sync_status === 'pending' ? 'held' : null;
}

/**
 * Would this feed run now if its pinned device answered? It is active and has
 * work queued, a cron, or a webhook route (a dispatchable sync feed or a live
 * listener). A paused feed runs nothing until someone resumes it, and a feed
 * with none of these synced once at auto-wire and nothing runs it again.
 */
function feedAwaitsDevice(row: FeedHealthRow): boolean {
  if (row.feed_status !== 'active') return false;
  if (row.has_queued_work || row.webhook_driven === true) return true;
  return row.operations?.includes('sync') === true && Boolean(row.schedule);
}

function classifyFeed(
  row: FeedHealthRow,
  cfg: ConnectorHealthConfig,
  nowMs: number,
  connectionAwaitsDevice: boolean
): ClassifiedFeed {
  const cf = Number(row.consecutive_failures ?? 0);
  const input = {
    operations: row.operations,
    store: row.store,
    status: row.feed_status,
    schedule: row.schedule,
    webhook_driven: row.webhook_driven,
    last_sync_status: row.last_sync_status,
    last_sync_at: row.last_sync_at,
    consecutive_failures: cf,
    connection_status: row.connection_status,
    auth_profile_status: row.auth_profile_status,
  };
  const semantics = deriveFeedHealthSemantics(input);

  const operatorPausedClean = row.feed_status === 'paused' && cf === 0;
  const syncable = row.operations?.includes('sync') === true;
  // `no_trigger` is deliberately NOT excluded here: a dispatch-less feed still
  // pages when it fails or its device goes silent. Only its freshness is
  // ignored (`redispatchable` below). Measured on prod 2026-12-11: of 15
  // flagged browser-extension connections with an online device, 14 had no
  // failed feed and no cron. Their feeds synced once at auto-wire, nothing ran
  // them again, and Rule C called them stopped seven days later.
  const expected =
    syncable && semantics.attention !== 'needs_auth' && !operatorPausedClean;

  // A connection pinned to a device worker that has been silent for days is
  // collecting nothing, however healthy its stored sync columns look. See
  // `DEVICE_OFFLINE_HOURS` for why this is not the semantics module's
  // dispatch-grade 120s `attention='device_offline'`. The silence fails every
  // expected feed only while some feed of the connection is waiting on the
  // device. Measured on prod 2026-12-11: 35 browser-extension connections on
  // a long-silent device had no cron, no due time, no unfinished run and no
  // failed feed, and their admins were told every feed was failing.
  const deviceStale = row.device_stale === true && connectionAwaitsDevice;
  const stallState = expected ? feedStallState(row, cfg, nowMs) : null;
  const stalled = stallState === 'stalled';

  // A device can disappear between claim and completion without its source
  // failing. Require persistence before paging for those feeds; unpinned
  // feeds retain immediate failure detection. Long-silent devices and stalled
  // schedules still count independently, including with no failure budget used.
  const failing =
    expected &&
    ((!row.device_pinned && row.last_sync_status === 'failed') ||
      cf >= cfg.failureThreshold ||
      deviceStale ||
      stalled);

  const persistent =
    expected && (cf >= cfg.failureThreshold || deviceStale || stalled);

  const listenerOnStaleDevice =
    deviceStale &&
    row.feed_status === 'active' &&
    semantics.executionMode === 'source_only' &&
    semantics.attention !== 'needs_auth' &&
    row.webhook_driven === true;

  return {
    expected,
    failing,
    persistent,
    redispatchable: !hasNoDispatchPath(input),
    holdsEpisode: stallState === 'held',
    listenerOnStaleDevice,
  };
}

/**
 * Has a connection outlived the grace window for the "never started" rules?
 *
 * An unparseable or missing `created_at` reads as elapsed, matching the
 * fail-closed stance the zero-feed rule already takes: an install problem we
 * cannot date is still an install problem.
 */
function neverCollectedGraceElapsed(
  connectionCreatedAt: Date | string | undefined,
  cfg: ConnectorHealthConfig,
  nowMs: number
): boolean {
  const createdAtMs = tsTimeOrNull(connectionCreatedAt);
  if (createdAtMs === undefined) return true;
  return nowMs - createdAtMs >= cfg.neverCollectedGraceHours * 60 * 60 * 1000;
}

/**
 * Per-connection aggregation over the classified feeds. Returns the tripped
 * rule plus the aggregate detail an alert carries, or null if healthy. Order
 * matters: zero-feeds is checked before all-feeds-failing (which is vacuously
 * true with zero feeds).
 */
function classify(
  rows: FeedHealthRow[],
  cfg: ConnectorHealthConfig,
  nowMs: number
): {
  reason: UnhealthyReason;
  feedCount: number;
  failingFeedCount: number;
  newestSyncAt: string | null;
  lastError: string | null;
  lastErrorCode: string | null;
} | null {
  const feeds = rows.filter((r) => r.feed_id != null);
  const feedCount = feeds.length;

  // ACL failure has no feed symptom, so it takes precedence over feed rules.
  if (rows[0]?.acl_state_failed === true) {
    const lastError = isAclErrorMessage(rows[0].connection_error_message)
      ? rows[0].connection_error_message
      : null;
    return {
      reason: 'acl_failed',
      feedCount,
      failingFeedCount: 0,
      newestSyncAt: null,
      lastError,
      lastErrorCode: null,
    };
  }

  // Rule B: active connection that should have an automatically-created
  // collector feed but has zero non-deleted feeds after the longer zero-feed
  // grace window.
  if (feedCount === 0) {
    // Chat rows are transports, not collectors. A channel-less chat connection
    // must not trip the collector-only zero-feed rule.
    if (rows[0]?.credential_mode != null) return null;
    // A consent-only connection holds an OAuth grant for cloud-delegated token
    // fetch and MUST have no feeds — the member's data stays on their local
    // instance, and `manage_feeds` refuses feeds on one outright. Zero feeds is
    // the designed state, not an install problem.
    //
    // Measured on prod 2026-09-15: all 8 active consent-only zero-feed
    // connections carried `unhealthy_alerted_at`, the oldest since 2026-07-09 —
    // this rule has been paging on connections working exactly as intended, and
    // no operator action could ever clear them.
    if (rows[0]?.consent_only === true) return null;
    // Operation-only, source-only, and user-managed-only connectors
    // legitimately have no automatic collector rows. If the definition is
    // missing, keep the alert fail-closed instead of hiding an install problem.
    if (rows[0]?.connector_has_auto_syncable_feeds === false) return null;
    const createdAtMs = tsTimeOrNull(rows[0]?.connection_created_at);
    if (
      createdAtMs !== undefined &&
      nowMs - createdAtMs < cfg.zeroFeedsGraceHours * 60 * 60 * 1000
    ) {
      return null;
    }
    return {
      reason: 'zero_feeds',
      feedCount: 0,
      failingFeedCount: 0,
      newestSyncAt: null,
      lastError: null,
      lastErrorCode: null,
    };
  }

  let expectedCount = 0;
  let failingExpectedCount = 0;
  let persistentCount = 0;
  let newestSyncAtMs: number | null = null;
  // Has any expected feed ever finished a sync, successfully or not?
  //
  // `last_sync_status` cannot answer this: the worker claim CTE stamps
  // 'pending' on every sync claim (worker-api/poll.ts) and a failure stamps
  // 'failed', so the column only ever reports the LATEST attempt and a feed
  // that collected for months reads as though it never had. `last_sync_at` is
  // written by both terminal paths and by neither the claim nor the enqueue, so
  // a NULL there is the one durable "this feed has never finished a run"
  // signal — the same definition `feed-health-semantics.ts` uses for
  // `never_run`.
  let everFinishedASync = false;
  let failingError: { text: string; code: string | null } | null = null;
  let expectedError: { text: string; code: string | null } | null = null;
  let listenerOnStaleDevice = false;

  // Decided per connection, not per feed: once one feed is waiting on a silent
  // device the whole connection is dark, and counting its idle siblings as
  // healthy would hide that outage below Rules A and D.
  const connectionAwaitsDevice = feeds.some(feedAwaitsDevice);

  for (const row of feeds) {
    const feed = classifyFeed(row, cfg, nowMs, connectionAwaitsDevice);
    if (feed.listenerOnStaleDevice) listenerOnStaleDevice = true;
    if (!feed.expected) continue;

    expectedCount += 1;
    if (!expectedError && row.last_error) expectedError = { text: row.last_error, code: row.last_error_code };
    if (feed.failing) {
      failingExpectedCount += 1;
      if (!failingError && row.last_error) failingError = { text: row.last_error, code: row.last_error_code };
    }
    if (feed.persistent) persistentCount += 1;

    if (row.last_sync_at) everFinishedASync = true;
    // A claim overwrites status, but the matching completed run still proves
    // the outcome at last_sync_at. Missing/pruned evidence stays unknown.
    const preservesLastSuccess = row.last_sync_status === 'pending' && row.last_sync_succeeded;
    if (feed.redispatchable && (row.last_sync_status === 'success' || preservesLastSuccess) && row.last_sync_at) {
      const syncMs = tsTimeOrNull(row.last_sync_at);
      if (syncMs !== undefined && (newestSyncAtMs === null || syncMs > newestSyncAtMs)) {
        newestSyncAtMs = syncMs;
      }
    }
  }

  const lastError = failingError ?? expectedError;

  // A connection whose only feeds are deliberately paused (cf=0), read-only,
  // streaming, or auth-waiting is NOT unhealthy — operator intent, on-demand
  // evaluation, or a sign-in the user must complete, none of which is a dead
  // collector. The exception is a live listener whose pinned device stopped
  // polling: nothing is receiving its messages. A connection that also has
  // expected feeds needs no separate rule, because a stale device already
  // fails every one of them below.
  if (expectedCount === 0) {
    if (!listenerOnStaleDevice) return null;
    return {
      reason: 'listener_device_offline',
      feedCount,
      failingFeedCount: 0,
      newestSyncAt: null,
      lastError: null,
      lastErrorCode: null,
    };
  }

  // Rule A: every feed the operator still EXPECTS to run is failing. The
  // numerator counts a single bad run for unpinned feeds; device-pinned feeds
  // require persistence or an independent device/schedule outage signal.
  let reason: UnhealthyReason;
  if (failingExpectedCount === expectedCount) {
    reason = 'all_feeds_failing';
  } else if (
    expectedCount >= cfg.degradedMinExpectedFeeds &&
    persistentCount / expectedCount >= cfg.degradedFailingRatio
  ) {
    // Rule D: a substantial proportion of expected feeds are failing
    // PERSISTENTLY, but at least one survivor keeps Rule A from firing (prod
    // LinkedIn 412 shape).
    reason = 'feeds_degraded';
  } else if (
    newestSyncAtMs !== null &&
    nowMs - newestSyncAtMs > cfg.noSyncDays * 24 * 60 * 60 * 1000
  ) {
    // Rule C: was collecting but stopped — newest successful sync across
    // EXPECTED, redispatchable feeds is older than NO_SYNC_DAYS. Scoped to
    // expected feeds so a feed that can never sync cannot keep the timestamp
    // fresh forever, and to redispatchable ones so a feed that synced once at
    // auto-wire cannot age into a false "stopped".
    reason = 'no_recent_sync';
  } else if (
    !everFinishedASync &&
    neverCollectedGraceElapsed(rows[0]?.connection_created_at, cfg, nowMs)
  ) {
    // Rule E: never started — no expected feed has ever FINISHED a sync, so
    // there is no "before" for any regression rule to measure against and this
    // connection was invisible to all of them. Deliberately keyed on
    // everFinishedASync and not on the newest SUCCESS: a connection that
    // collected for months and is now failing, or simply mid-run when the scan
    // lands, has no current success either, and calling that "never collected"
    // is both false and a worse description than the failure rules above
    // already give it. See NEVER_COLLECTED_GRACE_HOURS for the grace window.
    reason = 'never_collected';
  } else {
    return null;
  }

  return {
    reason,
    feedCount,
    failingFeedCount: failingExpectedCount,
    newestSyncAt: newestSyncAtMs === null ? null : new Date(newestSyncAtMs).toISOString(),
    lastError: lastError?.text ?? null,
    lastErrorCode: lastError?.code ?? null,
  };
}

/**
 * Run one connector-health scan. Emits a `logger.error` per newly-unhealthy
 * connection (transition into unhealthy), re-arms the marker for recovered
 * connections, and is a no-op alert-wise for connections that are still
 * unhealthy from a prior run.
 */
export async function runConnectorHealthCheck(
  deps: HealthDeps = {}
): Promise<ConnectorHealthResult> {
  const sql = deps.sql ?? getDb();
  const cfg = deps.config ?? DEFAULT_CONNECTOR_HEALTH_CONFIG;
  const nowMs = (deps.now ?? (() => Date.now()))();
  const notifyAuthExpired = deps.notifyAuthExpired ?? notifyBrowserAuthExpired;
  const notifyStopped = deps.notifyStopped ?? notifyConnectionStoppedCollecting;

  const rows = await loadConnectionHealthRows(sql, cfg);

  const result: ConnectorHealthResult = {
    scanned: new Set(rows.map((r) => r.connection_id)).size,
    unhealthy: 0,
    newlyAlerted: 0,
    recovered: 0,
    authNotified: 0,
    stoppedNotified: 0,
    details: [],
  };

  // The query returns one row per feed (or a single null-feed row for a
  // zero-feed connection). Group by connection so the classifier sees the whole
  // feed set before deciding.
  const byConnection = new Map<string, FeedHealthRow[]>();
  for (const row of rows) {
    const group = byConnection.get(row.connection_id);
    if (group) group.push(row);
    else byConnection.set(row.connection_id, [row]);
  }

  for (const [connectionIdStr, connectionRows] of byConnection) {
    const first = connectionRows[0];
    const connectionId = Number(connectionIdStr);
    const classified = classify(connectionRows, cfg, nowMs);

    if (!classified) {
      // An overdue feed mid-retry or on a sleeping device has no verdict yet.
      // Leave any open episode standing until a run actually finishes.
      const awaitsDevice = connectionRows.some(feedAwaitsDevice);
      const holding = connectionRows.some(
        (row) =>
          row.feed_id != null && classifyFeed(row, cfg, nowMs, awaitsDevice).holdsEpisode
      );
      if (holding) continue;
      // Healthy: re-arm the alert if it was previously flagged. The conditional
      // WHERE makes this a no-op for connections that were already healthy, and
      // counts a real recovery exactly once across replicas.
      const cleared = (await sql`
        UPDATE connections
        SET unhealthy_alerted_at = NULL, updated_at = now()
        WHERE id = ${connectionId}
          AND unhealthy_alerted_at IS NOT NULL
        RETURNING id
      `) as unknown as Array<{ id: string }>;
      if (cleared.length > 0) result.recovered += 1;
      continue;
    }

    const { reason } = classified;
    result.unhealthy += 1;

    const detail: UnhealthyConnection = {
      connectionId,
      organizationId: first.organization_id,
      connectorKey: first.connector_key,
      displayName: first.display_name,
      reason,
      feedCount: classified.feedCount,
      failingFeedCount: classified.failingFeedCount,
      lastSyncAt: classified.newestSyncAt,
      lastError: classified.lastError,
      lastErrorCode: classified.lastErrorCode,
    };
    result.details.push(detail);

    // Transition claim: only the replica whose UPDATE actually flips the marker
    // NULL→now() owns the alert. Concurrent ticks on other replicas get zero
    // rows back and stay silent — Postgres-mediated, no in-memory dedupe.
    //
    // The admins' notification commits in the SAME transaction as the claim.
    // The marker is what tells every later scan this episode was announced, so
    // a marker committed beside a notice that failed to persist would silence
    // the episode for good. On failure both roll back and the next tick
    // retries; the scan itself moves on to the next connection.
    const summary = stoppedCollectingSummary(detail);
    const renewal = reason !== 'acl_failed' && needsSignIn(detail.lastErrorCode)
      ? signInToRenew(connectionRows)
      : null;
    const authExpired = renewal !== null;
    let claimed: boolean;
    try {
      claimed = await sql.begin(async (tx) => {
        const rows = (await tx`
          UPDATE connections
          SET unhealthy_alerted_at = now(), updated_at = now()
          WHERE id = ${connectionId}
            AND unhealthy_alerted_at IS NULL
          RETURNING id
        `) as unknown as Array<{ id: string }>;
        if (rows.length === 0) return false; // already alerted on a prior tick

        // An expired site session gets its specific "needs sign-in" notice; any
        // other stop of a collecting connection gets the generic one.
        if (authExpired) {
          await notifyAuthExpired(
            {
              orgId: first.organization_id,
              connectionId,
              connectorKey: first.connector_key,
              authProfile: renewal.authProfile,
            },
            tx
          );
        } else if (summary) {
          await notifyStopped(
            {
              orgId: first.organization_id,
              connectionId,
              connectorKey: first.connector_key,
              displayName: first.display_name,
              summary,
              lastError: detail.lastError,
            },
            tx
          );
        }
        return true;
      });
    } catch (err) {
      logger.warn(
        { err, connection_id: connectionId },
        '[connector-health] failed to record unhealthy transition; retrying next tick'
      );
      continue;
    }
    if (!claimed) continue;

    result.newlyAlerted += 1;
    if (authExpired) result.authNotified += 1;
    else if (summary) result.stoppedNotified += 1;
    if (authExpired || summary) {
      emit(first.organization_id, {
        keys: ['notifications', 'notifications-unread-count'],
      });
    }

    // The operator alert, in the hosted logs. A stable `msg` keeps it
    // groupable per reason; the structured fields carry the org/connector
    // identifiers an operator needs to act.
    logger.error(
      {
        connection_id: connectionId,
        organization_id: first.organization_id,
        connector_key: first.connector_key,
        connection_display_name: first.display_name,
        reason,
        feed_count: detail.feedCount,
        failing_feed_count: detail.failingFeedCount,
        last_successful_sync_at: detail.lastSyncAt,
        last_error: detail.lastError,
      },
      `[connector-health] connector unhealthy (${reason}): ${first.connector_key}`
    );
  }

  return result;
}
