/**
 * POST /api/workers/dispatch-chrome-action
 *
 * Thin bridge: a connector running on the connector-worker fleet wants to
 * call a chrome connector action against the paired Owletto extension in
 * the same org. We:
 *
 *   1. Look up the parent connector run and its connection's declared browser
 *      resource, scoping the action to that resource's origins.
 *   2. Require the connection's bound Chrome extension to be online (an
 *      explicit target must name that same browser); there is no fallback.
 *   3. Enqueue an action run via `createConnectorOperationRun` (the same
 *      helper `manage_operations.execute` uses for device-bound calls).
 *   4. Await completion via the shared `waitForDeviceActionRun` (also
 *      reused from manage_operations).
 *   5. Return the action_output.
 *
 * Multi-replica safe by reuse: all signalling is via Postgres rows on the
 * `runs` table; the chrome extension's `/api/workers/complete-action` POST
 * can land on any replica and finalize the run row.
 */

import { BrowserInterruptionError, browserPageInterruption, type BrowserInterruptionReason, type ToolErrorCode } from '@lobu/core';
import { browserAccountHeldByOtherRun, browserRecoveryControl, saveSourceBrowserTab, sourceBrowserLease } from '../lib/browser-recovery';
import { BROWSER_VERIFY_OPERATION, constrainBrowserInput } from '@lobu/connector-sdk';
import { BROWSER_ACCOUNT_PROBE_METADATA_KEY, BROWSER_EXTENSION_UPDATE_REQUIRED, browserBindingSnapshot, connectionBrowserResource } from '../connectors/browser-resource';
import type { DispatchChromeActionRequest } from '@lobu/core/contracts/worker/protocol';
import type { Context } from 'hono';
import { resolveAutomationConnectionVisibilityUserId } from '../authz/automation-connection-visibility';
import { compileConnectionRowVisibility } from '../authz/connection-visibility';
import { resolveActingPrincipal, resolveStoredActingPrincipal } from '../authz/entity-policy';
import { applyRunConnectorPolicyAtClaim, CONNECTOR_PARENT_RUN_METADATA_KEY, evaluateStepCodeConditions } from '../authz/operation-run-policy';
import { POLICY_CODE_METADATA_KEY } from '../authz/policy-code';
import { POLICY_CONVERSATION_METADATA_KEY, readPolicyConversation, storedPolicyConversation } from '../authz/policy-conversation';
import { PolicyEvaluationNeeded } from '../policies/custom';
import { getDb, parsePgTextArray, pgTextArray } from '../db/client';
import { deviceServesWorkspaceSql } from '../utils/device-home';
import type { Env } from '../index';
import { notifyBrowserAuthExpired } from '../notifications/triggers';
import { waitForDeviceActionRun } from '../tools/admin/device-action-wait';
import { DEVICE_ONLINE_WINDOW_SECONDS } from '../utils/device-liveness';
import { DEVICE_PIN_TOMBSTONE_MESSAGES } from '../utils/device-pin-tombstones';
import { dependencyUnavailableFailure } from '../connectors/dependency-unavailable';
import { browserReopenInstruction } from '../connectors/browser-reopen';
import {
  BROWSER_SOURCE_TAB_KEY,
  browserSourceOutput,
  DUPLICATE_SOURCE_TABS_REASON,
  duplicateSourceTabsMessage,
  parseBrowserSourceTab,
  pinBrowserSourceTab,
  selectBrowserSourceTab,
} from './browser-source-tab';
import { errorMessage } from '../utils/errors';
import logger from '../utils/logger';
import { isUniqueViolation } from '../utils/pg-errors';
import { createConnectorOperationRun } from '../runs/queue-service';
import { isSourceFeedRead, SOURCE_FEED_READ_METADATA_KEY } from '../lib/device-feed-read-protocol';
import { scrubSourceReadRun } from '../lib/source-read-run';
import { normalizePageActivationUrl, refuseDraftInOpeningBrowser } from '../runs/page-activation';
import {
  browserActionContextFromMetadata,
  browserContextWithFlow,
  runScopedBrowserActionContext,
} from './browser-action-context';

/** Live unique index: one chrome connection per (org, device_worker) pin. */
const CHROME_DEVICE_PIN_UNIQUE = 'idx_connections_org_connector_device_live';

/** How often, and for how long, an account probe is repeated once its unloaded page is in view. Leaves a 30 s read time to finish. */
const PROBE_RELOAD_POLL_MS = 1_000;
const PROBE_RELOAD_WAIT_MS = 8_000;

/**
 * In-process rebind mutex on globalThis so duplicate module evaluations
 * (bun test / vitest path variants) still share one lock map.
 * DB locks cover multi-replica; this covers same-process concurrent callers.
 */
const rebindLocks: Map<string, Array<() => void>> = (() => {
  const g = globalThis as typeof globalThis & {
    __lobuChromeRebindLocks?: Map<string, Array<() => void>>;
  };
  if (!g.__lobuChromeRebindLocks) {
    g.__lobuChromeRebindLocks = new Map();
  }
  return g.__lobuChromeRebindLocks;
})();

async function withChromeRebindLock<T>(
  organizationId: string,
  connectionId: number,
  fn: () => Promise<T>
): Promise<T> {
  const key = `${organizationId}:${Number(connectionId)}`;
  while (rebindLocks.has(key)) {
    await new Promise<void>((resolve) => {
      rebindLocks.get(key)!.push(resolve);
    });
  }
  rebindLocks.set(key, []);
  try {
    return await fn();
  } finally {
    const waiters = rebindLocks.get(key) ?? [];
    rebindLocks.delete(key);
    for (const wake of waiters) wake();
  }
}

export interface ChromeActionDispatchResult {
  status: 'completed' | 'failed' | 'timeout';
  output?: Record<string, unknown>;
  error_message?: string;
  /** Why the step failed, as its own completion reported it. */
  error_code?: ToolErrorCode;
  interruption?: { reason: BrowserInterruptionReason; message: string };
}

export type ResolveOnlineChromeOptions = {
  /**
   * Prefer this device_workers.id when it is an online debugger-capable
   * chrome-extension. Used for browser affinity: a data connection may set
   * device_worker_id to a chrome-extension worker to mean
   * "scrape with this browser" (the parent connector run stays on the fleet — see
   * poll.ts browser-affinity claim rules).
   */
  preferredDeviceWorkerId?: string | null;
  /**
   * When preferredDeviceWorkerId is set but that extension is offline / not
   * eligible, fail instead of falling back to last_seen (avoids scraping the
   * wrong profile). Default true when a preference is provided.
   */
  failIfPreferredOffline?: boolean;
};

type ChromeConnRow = {
  connection_id: number;
  current_pin: string | null;
  /** Online debugger-capable worker id for current_pin, else null. */
  pin_online_worker_id: string | null;
};

/**
 * Resolve an online Owletto Chrome extension to run a chrome action against.
 *
 * Resolution order:
 *   1. preferredDeviceWorkerId if online + chrome-extension + debugger:
 *      - return the chrome connection already pinned to it (no UPDATE)
 *      - else rebind a safe candidate (NULL / offline pin; or the sole chrome
 *        row for single-connection affinity rebind)
 *   2. No preference: sticky online pin on any chrome row (deterministic by id)
 *   3. Freshest unowned online worker + safe rebind candidate (heal NULL/stale)
 *
 * Never steals a device pin already held by another live chrome connection —
 * that hits idx_connections_org_connector_device_live and used to 500 the
 * dispatcher (multi-Chrome orgs: Mac mini + MacBook).
 */
export async function resolveOnlineChromeConnection(
  organizationId: string,
  sql = getDb(),
  opts: ResolveOnlineChromeOptions = {}
): Promise<{ connectionId: number; deviceWorkerId: string } | null> {
  const preferredId = opts.preferredDeviceWorkerId ?? null;
  const failIfPreferredOffline =
    opts.failIfPreferredOffline ?? preferredId != null;

  const chromeRows = (await sql`
    SELECT
      con.id AS connection_id,
      con.device_worker_id AS current_pin,
      pinned.id AS pin_online_worker_id
    FROM connections con
    LEFT JOIN device_workers pinned
      ON pinned.id = con.device_worker_id
     AND ${deviceServesWorkspaceSql(sql, sql`con.organization_id`, 'pinned')}
     AND pinned.platform = 'chrome-extension'
     AND pinned.capabilities::jsonb @> '["browser.debugger"]'::jsonb
     AND pinned.last_seen_at > now() - make_interval(secs => ${DEVICE_ONLINE_WINDOW_SECONDS})
    WHERE con.organization_id = ${organizationId}
      AND con.connector_key = 'chrome'
      AND con.status = 'active'
      AND con.deleted_at IS NULL
    ORDER BY con.id ASC
  `) as ChromeConnRow[];

  if (chromeRows.length === 0) return null;

  const onlineWorkers = (await sql`
    SELECT dw.id
    FROM device_workers dw
    WHERE ${deviceServesWorkspaceSql(sql, organizationId)}
      AND dw.platform = 'chrome-extension'
      AND dw.capabilities::jsonb @> '["browser.debugger"]'::jsonb
      AND dw.last_seen_at > now() - make_interval(secs => ${DEVICE_ONLINE_WINDOW_SECONDS})
    ORDER BY dw.last_seen_at DESC
  `) as Array<{ id: string }>;

  const onlineWorkerIds = new Set(onlineWorkers.map((w) => w.id));

  const logSelection = (
    reason: string,
    connectionId: number,
    deviceWorkerId: string,
    repaired: boolean
  ) => {
    logger.info(
      {
        organization_id: organizationId,
        preferred_device_worker_id: preferredId,
        chrome_connection_id: connectionId,
        device_worker_id: deviceWorkerId,
        selection_reason: reason,
        repaired,
        chrome_connection_count: chromeRows.length,
      },
      '[dispatchChromeAction] chrome connection resolved'
    );
  };

  // Active owner of a target worker (no UPDATE). Always re-read from DB so a
  // paused/deleted row cannot win over the active-only chromeRows snapshot.
  const findOwnerOf = async (
    deviceWorkerId: string
  ): Promise<number | null> => {
    const rows = (await sql`
      SELECT id
      FROM connections
      WHERE organization_id = ${organizationId}
        AND connector_key = 'chrome'
        AND device_worker_id = ${deviceWorkerId}::uuid
        AND deleted_at IS NULL
        AND status = 'active'
      LIMIT 1
    `) as Array<{ id: number }>;
    return rows[0]?.id ?? null;
  };

  /**
   * Rebind `connectionId` onto `deviceWorkerId` only when, under a row lock:
   *   - the source pin still matches `expectedSourcePin` (CAS)
   *   - the connection is still active
   *   - the target worker is still free of any live (non-deleted) chrome pin
   *     — the unique index includes paused rows, so those also block
   * Serializes concurrent rebinds of the same sole/NULL candidate so two
   * replicas cannot each return the connection paired with a different worker.
   */
  const rebindChromeToWorker = async (
    connectionId: number,
    deviceWorkerId: string,
    reason: string,
    expectedSourcePin: string | null
  ): Promise<{ connectionId: number; deviceWorkerId: string } | null> => {
    const existingOwner = await findOwnerOf(deviceWorkerId);
    if (existingOwner != null) {
      logSelection(`${reason}:existing_owner`, existingOwner, deviceWorkerId, false);
      return { connectionId: existingOwner, deviceWorkerId };
    }

    const connIdNum = Number(connectionId);
    return withChromeRebindLock(organizationId, connIdNum, async () => {
    // Re-check owner after acquiring the in-process lock (another concurrent
    // caller in this process may have rebound the target already).
    const ownerAfterLock = await findOwnerOf(deviceWorkerId);
    if (ownerAfterLock != null) {
      logSelection(
        `${reason}:existing_owner`,
        ownerAfterLock,
        deviceWorkerId,
        false
      );
      return { connectionId: ownerAfterLock, deviceWorkerId };
    }

    // Must run on ONE reserved connection: FOR UPDATE only serializes when
    // every statement shares a backend. sql.begin() holds a pool connection.
    try {
      const result = await sql.begin(async (tx) => {
        await tx`
          SELECT pg_advisory_xact_lock(
            hashtext(${`chrome-rebind:${organizationId}`}),
            ${connIdNum}::int
          )
        `;

        const locked = (await tx`
          SELECT id, device_worker_id, status
          FROM connections
          WHERE id = ${connIdNum}
            AND deleted_at IS NULL
          FOR UPDATE
        `) as Array<{
          id: number;
          device_worker_id: string | null;
          status: string;
        }>;

        if (locked.length === 0) {
          return { kind: 'miss' as const };
        }
        const row = locked[0];
        if (row.status !== 'active') {
          return { kind: 'miss' as const };
        }

        const currentPin =
          row.device_worker_id == null ? null : String(row.device_worker_id);
        const expected =
          expectedSourcePin == null ? null : String(expectedSourcePin);
        if (currentPin !== expected) {
          return { kind: 'cas_miss' as const };
        }

        const holders = (await tx`
          SELECT id, status
          FROM connections
          WHERE organization_id = ${organizationId}
            AND connector_key = 'chrome'
            AND device_worker_id = ${deviceWorkerId}::uuid
            AND deleted_at IS NULL
            AND id <> ${connIdNum}
          LIMIT 1
        `) as Array<{ id: number; status: string }>;

        if (holders.length > 0) {
          if (holders[0].status === 'active') {
            return {
              kind: 'owner' as const,
              connectionId: Number(holders[0].id),
              deviceWorkerId,
            };
          }
          return { kind: 'blocked_inactive_holder' as const };
        }

        const updated = (await tx`
          UPDATE connections
          SET device_worker_id = ${deviceWorkerId}::uuid,
              error_message = CASE
                WHEN error_message = ANY(${pgTextArray([...DEVICE_PIN_TOMBSTONE_MESSAGES])}::text[])
                THEN NULL
                ELSE error_message
              END,
              updated_at = now()
          WHERE id = ${connIdNum}
            AND deleted_at IS NULL
            AND status = 'active'
            AND device_worker_id IS NOT DISTINCT FROM ${expectedSourcePin}::uuid
          RETURNING id, device_worker_id
        `) as Array<{ id: number; device_worker_id: string }>;

        if (
          updated.length > 0 &&
          String(updated[0].device_worker_id) === deviceWorkerId
        ) {
          return {
            kind: 'rebound' as const,
            connectionId: connIdNum,
            deviceWorkerId,
          };
        }
        return { kind: 'miss' as const };
      });

      if (result.kind === 'rebound') {
        // Post-commit verify: even with FOR UPDATE, last-writer-wins can leave
        // a concurrent caller holding a stale {connectionId, deviceWorkerId}
        // pair. Only succeed if the committed pin still matches our target.
        const verify = (await sql`
          SELECT device_worker_id
          FROM connections
          WHERE id = ${connectionId}
            AND deleted_at IS NULL
            AND status = 'active'
          LIMIT 1
        `) as Array<{ device_worker_id: string | null }>;
        const committed =
          verify[0]?.device_worker_id == null
            ? null
            : String(verify[0].device_worker_id);
        if (committed === deviceWorkerId) {
          logSelection(reason, connectionId, deviceWorkerId, true);
          return { connectionId, deviceWorkerId };
        }
        logSelection(
          `${reason}:post_commit_mismatch`,
          connectionId,
          deviceWorkerId,
          false
        );
        // Fall through: maybe our target is now owned by an active row.
      } else if (result.kind === 'owner') {
        logSelection(
          `${reason}:existing_owner`,
          result.connectionId,
          result.deviceWorkerId,
          false
        );
        return {
          connectionId: result.connectionId,
          deviceWorkerId: result.deviceWorkerId,
        };
      }

      // CAS miss / blocked inactive holder / post-commit mismatch — claim only
      // if an active owner of *our* target now exists. Never pair this
      // connection with a worker it no longer points at.
      const winner = await findOwnerOf(deviceWorkerId);
      if (winner != null) {
        logSelection(`${reason}:race_winner`, winner, deviceWorkerId, false);
        return { connectionId: winner, deviceWorkerId };
      }
      if (result.kind !== 'rebound') {
        logSelection(`${reason}:${result.kind}`, connectionId, deviceWorkerId, false);
      }
      return null;
    } catch (err) {
      if (isUniqueViolation(err, CHROME_DEVICE_PIN_UNIQUE)) {
        const winner = await findOwnerOf(deviceWorkerId);
        if (winner != null) {
          logSelection(`${reason}:unique_recovery`, winner, deviceWorkerId, false);
          return { connectionId: winner, deviceWorkerId };
        }
        return null;
      }
      throw err;
    }
    });
  };

  /**
   * Pick a chrome row safe to rebind onto an unowned target worker.
   * Never steals a pin held by a *different* live chrome connection on that
   * target (caller checks ownership first). Source candidates:
   *   1. NULL pin
   *   2. Offline / ineligible pin
   *   3. Sole chrome connection (single-connection browser-affinity rebind)
   */
  const pickRebindCandidate = (): ChromeConnRow | null => {
    const nullPinned = chromeRows.find((r) => r.current_pin == null);
    if (nullPinned) return nullPinned;
    const offlinePinned = chromeRows.find((r) => r.pin_online_worker_id == null);
    if (offlinePinned) return offlinePinned;
    if (chromeRows.length === 1) return chromeRows[0];
    return null;
  };

  // --- Preferred browser affinity ---
  if (preferredId) {
    if (onlineWorkerIds.has(preferredId)) {
      const ownerId = await findOwnerOf(preferredId);
      if (ownerId != null) {
        logSelection('preferred_existing_owner', ownerId, preferredId, false);
        return { connectionId: ownerId, deviceWorkerId: preferredId };
      }

      const candidate = pickRebindCandidate();
      if (!candidate) {
        // Multi-chrome: every chrome row is sticky on another online browser
        // and preferred has no chrome lane. Do not steal.
        logger.info(
          {
            organization_id: organizationId,
            preferred_device_worker_id: preferredId,
            chrome_connection_count: chromeRows.length,
            selection_reason: 'preferred_unowned_no_rebind_candidate',
          },
          '[dispatchChromeAction] chrome connection unresolved'
        );
        return null;
      }

      return rebindChromeToWorker(
        candidate.connection_id,
        preferredId,
        'preferred_rebind',
        candidate.current_pin
      );
    }

    if (failIfPreferredOffline) {
      return null;
    }
    // Preferred offline and fallback allowed — continue to sticky / heal.
  }

  // --- Sticky: any chrome already online (multi-Chrome: do not jump to last_seen) ---
  // Re-check active status so a concurrently paused row cannot be selected.
  const sticky = chromeRows.find((r) => r.pin_online_worker_id != null);
  if (sticky?.pin_online_worker_id) {
    const stillActiveOwner = await findOwnerOf(sticky.pin_online_worker_id);
    if (stillActiveOwner != null) {
      logSelection(
        'sticky_online_pin',
        stillActiveOwner,
        sticky.pin_online_worker_id,
        false
      );
      return {
        connectionId: stillActiveOwner,
        deviceWorkerId: sticky.pin_online_worker_id,
      };
    }
    // Snapshot was stale (paused/deleted mid-flight) — fall through to heal.
  }

  // --- Heal: freshest online worker not owned by an *active* chrome row ---
  // Live NOT EXISTS (not the start-of-call snapshot) so a concurrently
  // paused owner does not block healing onto that worker.
  const unownedOnline = (await sql`
    SELECT dw.id
    FROM device_workers dw
    WHERE ${deviceServesWorkspaceSql(sql, organizationId)}
      AND dw.platform = 'chrome-extension'
      AND dw.capabilities::jsonb @> '["browser.debugger"]'::jsonb
      AND dw.last_seen_at > now() - make_interval(secs => ${DEVICE_ONLINE_WINDOW_SECONDS})
      AND NOT EXISTS (
        SELECT 1
        FROM connections con
        WHERE con.organization_id = ${organizationId}
          AND con.connector_key = 'chrome'
          AND con.device_worker_id = dw.id
          AND con.deleted_at IS NULL
          AND con.status = 'active'
      )
    ORDER BY dw.last_seen_at DESC
    LIMIT 1
  `) as Array<{ id: string }>;
  if (unownedOnline.length === 0) {
    return null;
  }

  const candidate = pickRebindCandidate();
  if (!candidate) {
    return null;
  }

  return rebindChromeToWorker(
    candidate.connection_id,
    unownedOnline[0].id,
    'heal_unowned_online',
    candidate.current_pin
  );
}

/**
 * Reserved key in a chrome action's input: "dispatch this to the browser paired
 * with THIS chrome connection". It must resolve to the parent connection's
 * bound browser; naming any other browser fails closed with
 * `browser_binding_mismatch`, so it can never move an action onto a different
 * signed-in account. Page-activated operations do not use it: the activated
 * run's device pin below beats it.
 *
 * Consumed and stripped here — never forwarded to the extension.
 */
export const TARGET_BROWSER_CONNECTION_INPUT_KEY = 'target_browser_connection_id';

/**
 * The chrome connections an explicit browser target may name, joined to their
 * browser as `dw`. Applies the same org/private boundary used by discovery and
 * execution: a headless run has no principal and can therefore target
 * org-visible rows only; a user may additionally target their own private browser.
 */
function targetableBrowserConnectionsSql(sql: ReturnType<typeof getDb>, organizationId: string, visibilityUserId: string | null) {
  const visibility = sql.unsafe(
    compileConnectionRowVisibility({ organizationId, principal: visibilityUserId }, 'con')
  );
  return sql`
    FROM connections con
    JOIN device_workers dw ON dw.id = con.device_worker_id
      AND ${deviceServesWorkspaceSql(sql, sql`con.organization_id`)}
      AND dw.user_id = con.created_by
    WHERE con.organization_id = ${organizationId}
      AND con.connector_key = 'chrome'
      AND con.status = 'active'
      AND con.deleted_at IS NULL
      ${visibility}
      AND dw.platform = 'chrome-extension'`;
}

/**
 * This browser's chrome connection slot, as an explicit browser target sees it:
 * the connection to name (`connectionId`), an empty slot (`connectionId: null`)
 * another chrome connection may move into, or `null` when a connection that
 * cannot be targeted (paused, for instance) holds it. Every live row reserves
 * the device in `idx_connections_org_connector_device_live`, whatever its status.
 */
export async function browserConnectionSlot(
  organizationId: string,
  visibilityUserId: string | null,
  deviceWorkerId: string,
  sql = getDb()
): Promise<{ connectionId: number | null } | null> {
  const [target] = (await sql`
    SELECT con.id ${targetableBrowserConnectionsSql(sql, organizationId, visibilityUserId)}
      AND dw.id = ${deviceWorkerId}::uuid
    ORDER BY con.id
    LIMIT 1
  `) as Array<{ id: number | string }>;
  if (target) return { connectionId: Number(target.id) };
  const held = await sql`
    SELECT 1 FROM connections
    WHERE organization_id = ${organizationId}
      AND connector_key = 'chrome'
      AND device_worker_id = ${deviceWorkerId}::uuid
      AND deleted_at IS NULL
    LIMIT 1
  `;
  return held.length > 0 ? null : { connectionId: null };
}

/**
 * Resolve the chrome-extension worker paired with an explicitly requested chrome
 * connection. Returns `{ error }` rather than falling back: an interactive action
 * that silently retargets is the defect we are fixing, and a wrong browser can
 * mean a wrong logged-in account.
 */
async function resolveTargetBrowserWorker(
  organizationId: string,
  visibilityUserId: string | null,
  rawTarget: unknown,
  sql: ReturnType<typeof getDb>
): Promise<{ deviceWorkerId: string } | { error: string }> {
  const targetId = typeof rawTarget === 'number' ? rawTarget : Number.NaN;
  if (!Number.isSafeInteger(targetId) || targetId <= 0) {
    return {
      error: `${TARGET_BROWSER_CONNECTION_INPUT_KEY} must be a positive integer chrome connection id, got ${JSON.stringify(rawTarget)}`,
    };
  }

  const rows = (await sql`
    SELECT dw.id ${targetableBrowserConnectionsSql(sql, organizationId, visibilityUserId)}
      AND con.id = ${targetId}
    LIMIT 1
  `) as Array<{ id: string }>;

  if (rows.length === 0) {
    return {
      error: `${TARGET_BROWSER_CONNECTION_INPUT_KEY}=${targetId} is not an active chrome connection paired to a browser in this organization.`,
    };
  }
  return { deviceWorkerId: rows[0].id };
}

/**
 * Look up browser affinity for a parent connector run: if its data connection is pinned
 * to a chrome-extension worker, that pin means "use this browser" (not "run
 * the parent connector on the extension" — see poll.ts).
 */
export async function preferredBrowserWorkerForConnection(
  connectionId: number | null | undefined,
  sql = getDb()
): Promise<string | null> {
  if (connectionId == null) return null;
  const rows = (await sql`
    SELECT dw.id
    FROM connections con
    JOIN device_workers dw ON dw.id = con.device_worker_id
    WHERE con.id = ${connectionId}
      AND con.deleted_at IS NULL
      AND dw.platform = 'chrome-extension'
    LIMIT 1
  `) as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

/**
 * Core chrome-action dispatch, callable in-process (no HTTP Context):
 *
 *   1. Pick an online paired Owletto chrome connection in `organizationId`.
 *   2. Enqueue a device-bound chrome action run via `createConnectorOperationRun`.
 *   3. Await completion via `waitForDeviceActionRun` and return its output.
 */
export async function dispatchChromeActionToExtension(params: {
  organizationId: string;
  actionKey: string;
  actionInput: Record<string, unknown>;
  /** Parent connector run id, also used to scope extension-owned tabs. */
  parentRunId: number;
  /** User principal used only to resolve private browser visibility. */
  visibilityUserId?: string | null;
  /** Abort the wait early (e.g. the calling reaction hit its budget). */
  abortSignal?: AbortSignal;
  /** Host-only recursion for the declared self-identity probe. Never accepted from worker input. */
  skipAccountProbe?: boolean;
  /** Host-only retention deadline; never accepted from connector input. */
  retainUntil?: string;
}): Promise<ChromeActionDispatchResult> {
  const {
    organizationId,
    actionKey,
    actionInput,
    parentRunId,
    visibilityUserId = null,
    abortSignal,
  } = params;
  const sql = getDb();

  const parentRows = (await sql`
    SELECT connection_id, connector_version, target_device_worker_id, action_key, created_by_user_id, automation_id,
           activated_by_device_worker_id, activation_tab_id,
           activation_target_urls, run_metadata, activation_kind, status,
           run_type, approval_status, policy_principal_kind, policy_principal_id
    FROM runs
    WHERE id = ${parentRunId}
      AND organization_id = ${organizationId}
    LIMIT 1
  `) as Array<{
    connection_id: number | null;
    connector_version: string | null;
    target_device_worker_id: string | null;
    action_key: string | null;
    created_by_user_id: string | null;
    automation_id: number | null;
    activated_by_device_worker_id: string | null;
    activation_tab_id: number | null;
    activation_target_urls: string | string[] | null;
    run_metadata: Record<string, unknown> | null;
    activation_kind: string | null;
    status: string;
    run_type: string;
    approval_status: string;
    policy_principal_kind: string | null;
    policy_principal_id: string | null;
  }>;
  if (parentRows.length === 0) {
    return {
      status: 'failed',
      error_message: `Parent run ${parentRunId} was not found in this organization.`,
    };
  }
  const parent = parentRows[0];
  const sourceRead = isSourceFeedRead(parent.run_metadata);
  if (parent.status !== 'running' || !['auto', 'approved'].includes(parent.approval_status)
    || !['sync', 'action'].includes(parent.run_type)) {
    return { status: 'failed', error_message: 'The parent connector run is no longer authorized to execute.' };
  }
  const browserResource = await connectionBrowserResource(organizationId, parent.connection_id, parent.connector_version);
  if (!browserResource) {
    return dependencyUnavailableFailure('browser_not_declared', 'This connection has no declared browser resource for its selected authentication mode.');
  }
  if (!browserResource.deviceWorkerId || (browserResource.profileDeviceId && browserResource.profileDeviceId !== browserResource.deviceWorkerId)) {
    return dependencyUnavailableFailure('browser_setup_required', 'Choose a paired Chrome browser for this connection before running it.');
  }
  if (browserResource.online && !browserResource.supportsScopedOrigins) {
    return dependencyUnavailableFailure('browser_upgrade_required', BROWSER_EXTENSION_UPDATE_REQUIRED);
  }
  if (parent.target_device_worker_id && parent.target_device_worker_id !== browserResource.deviceWorkerId) {
    return dependencyUnavailableFailure('browser_binding_mismatch', 'The connection browser changed after this run was created. Start a new run.');
  }
  const queuedBinding = parent.run_metadata?.browser_binding as Record<string, unknown> | undefined;
  if (queuedBinding && Object.entries(browserBindingSnapshot(browserResource)).some(([key, value]) => queuedBinding[key] !== value)) {
    return dependencyUnavailableFailure('browser_binding_mismatch', 'The browser account binding changed after this run was created. Start a new run.');
  }
  if (browserResource.profileStatus === 'revoked') return dependencyUnavailableFailure('browser_setup_required', 'This browser account was revoked. Reconnect it before continuing.');
  let scopedInput: Record<string, unknown>;
  try { scopedInput = constrainBrowserInput(browserResource.requirement, actionKey, actionInput); }
  catch (error) { return { status: 'failed', error_message: errorMessage(error) }; }
  const actor = parent.run_type === 'sync'
    ? await resolveActingPrincipal(sql, { organizationId, userId: parent.created_by_user_id, sessionAutomationId: parent.automation_id })
    : await resolveStoredActingPrincipal(sql, organizationId, parent.policy_principal_kind, parent.policy_principal_id);
  if (!actor.ownerResolved) {
    return { status: 'failed', error_message: 'The parent connector run has no valid requesting principal.' };
  }
  if (parent.activation_kind === 'page_visit' && parent.run_metadata?.page_activation_identity !== 'exact') {
    return { status: 'failed', error_message: 'This page activation is no longer executable. Create a new draft with its full URL.' };
  }
  const createdByUserId = parent.created_by_user_id;
  const automationId = parent.automation_id == null ? null : Number(parent.automation_id);
  const activatedDeviceWorkerId = params.skipAccountProbe ? null : parent.activated_by_device_worker_id;
  // A draft is filled in the browser its owner opened it in, whichever of theirs
  // that is. Everything else stays in the browser the connection is bound to.
  const browserDeviceId = parent.activated_by_device_worker_id ?? browserResource.deviceWorkerId;
  const activationTabId =
    params.skipAccountProbe || parent.activation_tab_id == null ? null : Number(parent.activation_tab_id);
  const activationTargetUrls = parsePgTextArray(parent.activation_target_urls);
  const browserContext = browserContextWithFlow(
    browserActionContextFromMetadata(parent.run_metadata) ??
      runScopedBrowserActionContext(parentRunId),
    parentRunId
  );

  const requiresPageActivation = actionInput.require_page_activation === true;
  if (
    actionKey === 'navigate' &&
    requiresPageActivation &&
    (!activatedDeviceWorkerId || activationTabId == null)
  ) {
    return {
      status: 'failed',
      error_message:
        'This browser operation requires an exact user page visit before it can run.',
    };
  }
  if (
    activatedDeviceWorkerId &&
    activationTabId != null &&
    actionKey === 'navigate'
  ) {
    let requestedUrl: string | null = null;
    if (typeof actionInput.url === 'string') {
      try {
        requestedUrl = normalizePageActivationUrl(actionInput.url);
      } catch {
        requestedUrl = null;
      }
    }
    if (!requestedUrl || !activationTargetUrls.includes(requestedUrl)) {
      return {
        status: 'failed',
        error_message:
          'Activated browser operations may not navigate the user-owned tab away from its matching page.',
      };
    }
    // Chrome must verify the live URL before returning the user-owned tab.
    // A stored activation is not evidence that this tab is still on that page.
  }
  // An explicit or activated browser must agree with the saved account binding.
  const rawTarget = (actionInput ?? {})[TARGET_BROWSER_CONNECTION_INPUT_KEY];
  let targetedBrowser = false;
  let preferredDeviceWorkerId: string | null;
  if (activatedDeviceWorkerId) {
    preferredDeviceWorkerId = activatedDeviceWorkerId;
    targetedBrowser = true;
  } else if (rawTarget != null) {
    const resolved = await resolveTargetBrowserWorker(
      organizationId,
      visibilityUserId,
      rawTarget,
      sql
    );
    if ('error' in resolved) {
      // Fail closed: never quietly stage on the scrape machine instead.
      return { status: 'failed', error_message: resolved.error };
    }
    preferredDeviceWorkerId = resolved.deviceWorkerId;
    targetedBrowser = true;
  } else if (parent.activated_by_device_worker_id) {
    // The account check runs in that same browser, in a tab of its own.
    preferredDeviceWorkerId = parent.activated_by_device_worker_id;
    targetedBrowser = true;
  } else {
    preferredDeviceWorkerId = await preferredBrowserWorkerForConnection(
      parent.connection_id,
      sql
    );
  }

  if (preferredDeviceWorkerId !== browserDeviceId) {
    return dependencyUnavailableFailure('browser_binding_mismatch', 'This operation targets a different browser than the connection. Use a connection bound to that browser account.');
  }
  const chromeConnection = await resolveOnlineChromeConnection(organizationId, sql, {
    preferredDeviceWorkerId,
    failIfPreferredOffline: true,
  });
  if (!chromeConnection) {
    return dependencyUnavailableFailure(
      'browser_offline',
      browserReopenInstruction({ origins: browserResource.requirement.origins,
        label: browserResource.deviceLabel, targeted: targetedBrowser }),
    );
  }

  let sourceLease = sourceRead ? await sourceBrowserLease(organizationId, parentRunId) : undefined;
  if (sourceLease && sourceLease.state !== 'reading') return { status: 'failed', error_message: 'This source read has ended.' };
  // A connector that declares a readiness probe never picks its own tab: the
  // host chooses it once per run, before the account probe and before any
  // verification can activate the connection, and every later step of the run
  // uses that tab. An exact recovery lease or a page activation already names
  // the tab, so neither is re-chosen.
  const selectsSourceTab = !!browserResource.requirement.readinessProbe && !params.skipAccountProbe
    && !sourceLease && !activatedDeviceWorkerId && activationTabId == null;
  let sourceTab = selectsSourceTab ? parseBrowserSourceTab(parent.run_metadata?.[BROWSER_SOURCE_TAB_KEY]) : undefined;
  /** The bound account the choice already read off the chosen tab, so the account probe below does not repeat it. */
  let selectedAccountId: string | undefined;
  if (selectsSourceTab && !sourceTab) {
    const chosen = await selectBrowserSourceTab({
      requirement: browserResource.requirement,
      boundAccountId: browserResource.accountId,
      waitForReady: actionKey === BROWSER_VERIFY_OPERATION,
      step: (key, input, signal) => dispatchChromeActionToExtension({
        ...params, actionKey: key, actionInput: input, skipAccountProbe: true, abortSignal: signal ?? abortSignal,
      }),
      signal: abortSignal,
    });
    if ('failure' in chosen) return chosen.failure;
    if (!chosen.tab.ready && chosen.tab.matching_tabs > 1) {
      // Several tabs and none usable: a person has to close one or let Lobu drive the ready one.
      if (actionKey === BROWSER_VERIFY_OPERATION) {
        return { status: 'completed', output: { browser_ready: false, account_verified: false,
          source: { ...browserSourceOutput(chosen.tab), reason: DUPLICATE_SOURCE_TABS_REASON } } };
      }
      return dependencyUnavailableFailure(DUPLICATE_SOURCE_TABS_REASON,
        duplicateSourceTabsMessage(chosen.tab, browserResource.requirement.origins));
    }
    sourceTab = await pinBrowserSourceTab(organizationId, parentRunId, chosen.tab);
    if (!sourceTab) return { status: 'failed', error_message: 'The parent connector run is no longer authorized to execute.' };
    if (chosen.accountVerified && sourceTab.tab_id === chosen.tab.tab_id) selectedAccountId = browserResource.accountId ?? undefined;
  }
  if (sourceTab && typeof actionInput.tab_id === 'number' && actionInput.tab_id !== sourceTab.tab_id) {
    return { status: 'failed', error_message: 'This operation is pinned to its selected source tab; it may not act in another tab on the source.' };
  }
  const probe = browserResource.requirement.accountProbe;
  const verifiedBinding = parent.run_metadata?.browser_verified as Record<string, unknown> | undefined;
  const alreadyVerified = verifiedBinding?.device_worker_id === browserDeviceId
    && verifiedBinding?.auth_profile_id === browserResource.authProfileId
    && verifiedBinding?.account_id === browserResource.accountId;
  if (!params.skipAccountProbe && probe && (!alreadyVerified || (sourceLease && actionKey === 'close_tab'))) {
    if (!browserResource.live || !browserResource.authProfileId) {
      return dependencyUnavailableFailure('browser_setup_required', 'Connect this browser account before reading it.');
    }
    const probeStep = (key: string, input: Record<string, unknown>) => dispatchChromeActionToExtension({
      ...params, actionKey: key, actionInput: input, skipAccountProbe: true,
    });
    // A leased read probes its exact source tab, and a selected source its
    // chosen tab, not the probe URL.
    const leasedTab = sourceLease?.tab;
    const nav: ChromeActionDispatchResult = leasedTab ?? sourceTab
      ? { status: 'completed', output: { tab_id: (leasedTab ?? sourceTab)!.tab_id } }
      : await probeStep('navigate', { url: probe.url, ...(sourceLease ? { new_tab: true } : { persistent: true }), wait_for_load: true });
    if (nav.status !== 'completed') return nav;
    const tabId = nav.output?.tab_id;
    if (typeof tabId !== 'number') return { status: 'failed', error_message: 'Browser account probe did not return a tab.' };
    // Setup is interactive: the user needs to see the provider's sign-in page.
    // Source reads and draft checks start the same probe without taking focus.
    if (parent.action_key === BROWSER_VERIFY_OPERATION) {
      const focused = await probeStep('focus_tab', { tab_id: tabId, draw_attention: true });
      if (focused.status !== 'completed') return focused;
    }
    const readIdentity = () => probeStep('evaluate', { tab_id: tabId, expression: probe.expression, await_promise: true });
    let evaluated: ChromeActionDispatchResult = selectedAccountId !== undefined && tabId === sourceTab?.tab_id
      ? { status: 'completed', output: { value: { accountId: selectedAccountId } } }
      : await readIdentity();
    let interruption = browserPageInterruption(evaluated.output?.value);
    // A site may first serve a page that only finishes loading in view. Show the
    // tab the host opened for this probe and read it again. A page visit keeps
    // the user's own tab in front.
    if (interruption?.reason === 'loading_failure' && !leasedTab && !sourceTab && parent.activation_kind !== 'page_visit') {
      const shown = await probeStep('focus_tab', { tab_id: tabId, draw_attention: false });
      if (shown.status !== 'completed') return shown;
      const deadline = Date.now() + PROBE_RELOAD_WAIT_MS;
      while (interruption?.reason === 'loading_failure' && Date.now() < deadline && !abortSignal?.aborted) {
        await new Promise(resolve => setTimeout(resolve, PROBE_RELOAD_POLL_MS));
        evaluated = await readIdentity();
        interruption = browserPageInterruption(evaluated.output?.value);
      }
    }
    if (evaluated.status !== 'completed') return evaluated;
    if (interruption) return { status: 'failed', interruption, error_message: interruption.message };
    const identity = evaluated.output?.value as { accountId?: unknown; displayName?: unknown } | null;
    const accountId = typeof identity?.accountId === 'string' ? identity.accountId.trim() : '';
    const accountMismatch = !!accountId && !!browserResource.accountId && browserResource.accountId !== accountId;
    if (leasedTab && (!accountId || accountId.length > 512)) {
      // A source page may not expose the probe URL's identity data. Reject the
      // read without inventing evidence that its saved login has expired.
      const message = 'The expected browser account could not be verified on the source page.';
      return { status: 'failed', interruption: { reason: 'recovery_unavailable', message }, error_message: message };
    }
    if ((!accountId || accountId.length > 512 || accountMismatch) && browserDeviceId !== browserResource.deviceWorkerId) {
      // Another of the owner's browsers says nothing about the bound login, so
      // the connection stays as it is and the draft waits for the others.
      await refuseDraftInOpeningBrowser(sql, { organizationId, runId: parentRunId });
      return dependencyUnavailableFailure('browser_account_mismatch',
        `This browser is not signed in to the ${browserResource.connectorName} account this draft is for. Open the draft in a browser that is.`);
    }
    if (!accountId || accountId.length > 512 || accountMismatch) {
      const expiredConnections = await sql.begin(async tx => {
        await tx`UPDATE auth_profiles SET status = 'pending_auth', updated_at = now()
          WHERE id = ${browserResource.authProfileId} AND organization_id = ${organizationId} AND status <> 'revoked'`;
        return tx`UPDATE connections SET status = 'pending_auth', updated_at = now()
          WHERE id = ${parent.connection_id} AND organization_id = ${organizationId} AND status = 'active'
            AND auth_profile_id = ${browserResource.authProfileId} AND device_worker_id = ${browserResource.deviceWorkerId}::uuid
          RETURNING id, connector_key`;
      });
      // The persisted active -> pending transition claims this notice once,
      // including account mismatch, without classifying rendered error prose.
      for (const connection of expiredConnections) {
        await notifyBrowserAuthExpired({ orgId: organizationId, connectionId: Number(connection.id),
          connectorKey: connection.connector_key }).catch(error => logger.warn({ error }, 'Browser sign-in notification failed'));
      }
      // An assistant relays this sentence as is, so it names the site and the browser to act in.
      const site = `${browserResource.connectorName} at ${new URL(probe.url).host}`;
      return { interruption: { reason: accountMismatch ? 'account_mismatch' : 'login_required', message: accountMismatch ? 'Browser account changed.' : 'Browser sign-in is required.' }, ...(accountMismatch
        ? dependencyUnavailableFailure('browser_account_mismatch', `The Chrome browser paired with Lobu is signed in to a different account on ${site}. Restore the original login, then verify this connection again.`)
        : dependencyUnavailableFailure('browser_login_required', `Sign in to ${site} in the Chrome browser paired with Lobu, then verify this connection again.`)) };
    }
    if (!browserResource.accountId && parent.action_key !== BROWSER_VERIFY_OPERATION) {
      return dependencyUnavailableFailure('browser_setup_required', 'Verify this browser account before reading it.');
    }
    // A source tab that is not ready must not activate the connection.
    if (parent.action_key === BROWSER_VERIFY_OPERATION && (!sourceTab || sourceTab.ready)) {
      await sql.begin(async tx => {
        const verified = await tx`UPDATE auth_profiles SET status = 'active',
          auth_data = jsonb_build_object('mode', 'live', 'account_id', ${accountId}::text, 'verified_at', now()), updated_at = now()
          WHERE id = ${browserResource.authProfileId} AND organization_id = ${organizationId}
            AND device_worker_id = ${browserResource.deviceWorkerId}::uuid
            AND (auth_data->>'account_id' IS NULL OR auth_data->>'account_id' = ${accountId}) AND status <> 'revoked'
          RETURNING id`;
        if (!verified.length) throw new Error('Browser binding changed during verification; retry setup.');
        const bound = await tx`UPDATE connections SET status = 'active', updated_at = now()
          WHERE id = ${parent.connection_id} AND organization_id = ${organizationId}
            AND auth_profile_id = ${browserResource.authProfileId} AND device_worker_id = ${browserResource.deviceWorkerId}::uuid
            AND status IN ('pending_auth', 'active') AND deleted_at IS NULL RETURNING id`;
        if (!bound.length) throw new Error('Connection changed during browser verification; retry setup.');
      });
    }
    await sql`UPDATE runs SET run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${sql.json({ browser_verified: {
      device_worker_id: browserDeviceId, auth_profile_id: browserResource.authProfileId, account_id: accountId,
    } })} WHERE id = ${parentRunId} AND organization_id = ${organizationId} AND status = 'running'`;
    // A source's plain persistent navigation to the account probe page is
    // already complete if the probe loaded that exact URL and verified the
    // account on it. Preserve navigation after redirects or with other options.
    if (sourceRead && !sourceLease && parent.activation_kind !== 'page_visit'
      && !abortSignal?.aborted && actionKey === 'navigate'
      && scopedInput.url === probe.url && nav.output?.current_url === probe.url
      && scopedInput.persistent === true && scopedInput.wait_for_load === true
      && Object.keys(scopedInput).every((key) => ['url', 'persistent', 'wait_for_load', 'allowed_origins'].includes(key))) {
      return nav;
    }
    // The probe may have saved the first exact tab; reload so the source step
    // below shares that target instead of opening another.
    if (sourceLease) sourceLease = await sourceBrowserLease(organizationId, parentRunId);
  }
  if (actionKey === BROWSER_VERIFY_OPERATION) {
    if (parent.action_key !== BROWSER_VERIFY_OPERATION) return { status: 'failed', error_message: 'Browser verification requires its own authorized operation.' };
    if (!probe && (!sourceTab || sourceTab.ready)) {
      // Public scrapers can recover their missing browser dependency without
      // completing an independent credential flow or resuming paused feeds.
      await sql`UPDATE connections c SET status = 'active', updated_at = now()
        FROM connector_definitions cd
        WHERE c.id = ${parent.connection_id} AND c.organization_id = ${organizationId}
          AND c.status = 'pending_auth' AND c.deleted_at IS NULL
          AND c.device_worker_id = ${browserResource.deviceWorkerId}::uuid
          AND c.auth_profile_id IS NULL AND c.app_auth_profile_id IS NULL
          AND cd.organization_id = c.organization_id AND cd.key = c.connector_key
          AND cd.status = 'active' AND cd.version = ${parent.connector_version}
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(cd.auth_schema->'methods', '[]'::jsonb)) method
            WHERE method->>'type' <> 'none'
          )`;
    }
    const browserReady = !sourceTab || sourceTab.ready;
    return { status: 'completed', output: { browser_ready: browserReady, account_verified: !!probe && browserReady,
      ...(sourceTab ? { source: browserSourceOutput(sourceTab) } : {}) } };
  }
  // The connector's request for its persistent tab on the source is answered
  // with the selected tab, which is never navigated away from its page.
  if (sourceTab && actionKey === 'navigate' && scopedInput.persistent === true
    && scopedInput.tab_id === undefined && scopedInput.new_tab !== true) {
    return { status: 'completed', output: { tab_id: sourceTab.tab_id } };
  }

  const operationInput: Record<string, unknown> = { ...scopedInput };
  if (sourceLease?.tab && actionKey === 'navigate' && operationInput.new_tab === true) {
    // The account probe and source reader share ONE owned target. Never replace
    // a recovered page with about:blank or create another tab after a handoff.
    if (operationInput.url === 'about:blank') return { status: 'completed', output: { tab_id: sourceLease.tab.tab_id, browser_tab: sourceLease.tab } };
    operationInput.tab_id = sourceLease.tab.tab_id;
    delete operationInput.new_tab;
  }
  delete operationInput.browser_recovery_control;
  delete operationInput.retain_on_interruption;
  // Routing directive, not an extension argument — the extension must never see it.
  delete operationInput[TARGET_BROWSER_CONNECTION_INPUT_KEY];
  delete operationInput.require_page_activation;
  delete operationInput.browser_context_id;
  delete operationInput.browser_context_title;
  delete operationInput.browser_flow_id;
  delete operationInput.holder_run_id;
  delete operationInput.parent_run_id;

  // The step is made in its parent's conversation. Its code conditions run
  // here, before the transaction that creates and claims it.
  const conversation = storedPolicyConversation(parent.run_metadata);
  const evaluateStep = async () => evaluateStepCodeConditions({
    organizationId, connectionId: chromeConnection.connectionId, actionKey, actor,
    facts: { connector: 'chrome', operation: actionKey, connection_id: chromeConnection.connectionId, input: operationInput,
      caller: { kind: actor.kind, id: actor.id }, person: null,
      conversation: await readPolicyConversation(sql, organizationId, conversation) },
  });
  let runId: number;
  try {
    let policyCode = await evaluateStep();
    const createAndClaim = () => sql.begin(async (tx) => {
      // Fence every browser step, including probes, syncs and connector actions.
      // Acquisition and enqueue share the profile-before-run lock order.
      if (browserResource.authProfileId && await browserAccountHeldByOtherRun(organizationId, browserResource.authProfileId, parentRunId, tx)) {
        throw new BrowserInterruptionError('recovery_unavailable', 'This browser account is owned by another active source read or recovery.');
      }
      // A caller that already left must not enqueue a step nobody will wait for.
      if (abortSignal?.aborted) return null;
      // Serialize with source-read cancellation. A bridge call already in flight
      // may not enqueue fresh work after its waiter has closed the parent.
      let sourceDeadline: Date | undefined;
      if (sourceRead) {
        const [live] = await tx`SELECT expires_at FROM runs WHERE id = ${parentRunId}
          AND organization_id = ${organizationId} AND status = 'running'
          AND expires_at > current_timestamp FOR UPDATE`;
        // The reader already left: nothing to enqueue and nothing broke.
        if (!live || abortSignal?.aborted) return null;
        sourceDeadline = live.expires_at;
      }
      const child = await createConnectorOperationRun({
        organizationId,
        connectionId: chromeConnection.connectionId,
        connectorKey: 'chrome',
        operationKey: actionKey,
        operationInput,
        approvalMode: 'device',
        requireCompiledCode: false,
        policyPrincipalKind: actor.kind,
        policyPrincipalId: actor.id,
        createdByUserId,
        automationId,
        parentRunId,
        runMetadata: {
          browser_context: browserContext,
          ...(sourceLease ? { browser_recovery_control: browserRecoveryControl(sourceLease, params.retainUntil ? 'retain' : 'read', params.retainUntil) } : {}),
          source_attribution: parent.run_metadata?.source_attribution,
          [CONNECTOR_PARENT_RUN_METADATA_KEY]: parentRunId,
          ...(params.skipAccountProbe ? { [BROWSER_ACCOUNT_PROBE_METADATA_KEY]: true } : {}),
          ...(sourceRead ? { [SOURCE_FEED_READ_METADATA_KEY]: true } : {}),
          ...(conversation ? { [POLICY_CONVERSATION_METADATA_KEY]: conversation } : {}),
          ...(policyCode.length ? { [POLICY_CODE_METADATA_KEY]: policyCode } : {}),
        },
        db: tx,
      });
      if (sourceDeadline) await tx`UPDATE runs SET expires_at = ${sourceDeadline} WHERE id = ${child.runId}`;
      if (child.status === 'pending') {
        await applyRunConnectorPolicyAtClaim({ organizationId, runId: child.runId, sql: tx });
      }
      return child;
    });
    let claim: Awaited<ReturnType<typeof createAndClaim>>;
    for (let attempt = 0; ; attempt++) {
      try {
        claim = await createAndClaim();
        break;
      } catch (err) {
        // The conversation changed between evaluation and claim: nothing was
        // created, so evaluate again and retry.
        if (!(err instanceof PolicyEvaluationNeeded) || attempt >= 2) throw err;
        policyCode = await evaluateStep();
      }
    }
    if (claim === null) {
      logger.info(
        { parent_run_id: parentRunId, action_key: actionKey },
        sourceRead
          ? '[dispatchChromeAction] source read ended before the step was enqueued'
          : '[dispatchChromeAction] caller cancelled before the step was enqueued'
      );
      return {
        status: 'failed',
        error_message: sourceRead ? 'The source read is no longer active.' : 'The caller cancelled this browser step.',
      };
    }
    runId = claim.runId;
  } catch (err) {
    if (err instanceof BrowserInterruptionError) return { status: 'failed', interruption: { reason: err.reason, message: err.message }, error_message: err.message };
    const msg = errorMessage(err);
    logger.error(
      { err: msg, parent_run_id: parentRunId, action_key: actionKey },
      '[dispatchChromeAction] createConnectorOperationRun failed'
    );
    return { status: 'failed', error_message: msg };
  }

  logger.info(
    {
      run_id: runId,
      parent_run_id: parentRunId,
      parent_connection_id: parent.connection_id,
      action_key: actionKey,
      chrome_connection_id: chromeConnection.connectionId,
      device_worker_id: chromeConnection.deviceWorkerId,
      preferred_device_worker_id: preferredDeviceWorkerId,
      // true = the action named its browser; false = the connection's browser binding.
      targeted_browser: targetedBrowser,
    },
    '[dispatchChromeAction] dispatched'
  );

  try {
    const result = await waitForDeviceActionRun(runId, organizationId, abortSignal);
    if (result.status === 'pending_approval') {
      return { status: 'failed', error_message: 'The delegated browser step no longer has parent approval.' };
    }
    const output =
      result.output && typeof result.output === 'object' && !Array.isArray(result.output)
        ? (result.output as Record<string, unknown>)
        : undefined;
    if (sourceRead && output) await saveSourceBrowserTab(organizationId, parentRunId, output, chromeConnection.connectionId);
    const interruption = browserPageInterruption(output?.value);
    return { ...result, status: result.status, output, ...(interruption ? { interruption } : {}) };
  } finally {
    if (sourceRead) await scrubSourceReadRun(runId, organizationId);
  }
}

export async function dispatchChromeAction(c: Context<{ Bindings: Env }>) {
  let body: DispatchChromeActionRequest;
  try {
    body = await c.req.json<DispatchChromeActionRequest>();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (typeof body.parent_run_id !== 'number' || !body.parent_run_id) {
    return c.json({ error: 'parent_run_id is required' }, 400);
  }
  if (!body.worker_id?.trim()) {
    return c.json({ error: 'worker_id is required' }, 400);
  }
  if (!body.action_key?.trim()) {
    return c.json({ error: 'action_key is required' }, 400);
  }

  const sql = getDb();

  // Authorize: parent run must exist, be a running connector execution claimed
  // by this worker. Both sync() and execute() receive ctx.browser; the
  // parent's connection binding selects the browser.
  const parentRows = (await sql`
    SELECT r.organization_id, r.status, r.claimed_by, r.run_type,
           r.created_by_user_id, r.automation_id
    FROM runs r
    WHERE r.id = ${body.parent_run_id}
    LIMIT 1
  `) as Array<{
    organization_id: string;
    status: string;
    claimed_by: string | null;
    run_type: string;
    created_by_user_id: string | null;
    automation_id: number | null;
  }>;
  if (parentRows.length === 0) {
    return c.json({ error: 'parent_run not found' }, 404);
  }
  const parentRun = parentRows[0];
  if (parentRun.status !== 'running') {
    return c.json(
      { error: `parent_run is ${parentRun.status}, must be running` },
      409
    );
  }
  if (parentRun.claimed_by !== body.worker_id) {
    return c.json({ error: 'parent_run is not claimed by this worker' }, 403);
  }
  if (parentRun.run_type !== 'sync' && parentRun.run_type !== 'action') {
    return c.json(
      { error: `parent_run must be a sync or action run, got ${parentRun.run_type}` },
      400
    );
  }

  const visibilityUserId = await resolveAutomationConnectionVisibilityUserId(
    {
      organizationId: parentRun.organization_id,
      userId: parentRun.created_by_user_id,
      actingAutomationId: parentRun.automation_id,
    },
    sql
  );
  const result = await dispatchChromeActionToExtension({
    organizationId: parentRun.organization_id,
    actionKey: body.action_key,
    actionInput: body.action_input ?? {},
    parentRunId: body.parent_run_id,
    visibilityUserId,
    // The connector worker aborts this request when its own run ends; the
    // browser step must not be queued or awaited for a caller that left.
    abortSignal: c.req.raw.signal,
  });
  return c.json(result);
}
