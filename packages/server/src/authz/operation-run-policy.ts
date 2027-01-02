import { createSpan } from '@lobu/core';
import { admitOperationQuota, evaluateRunQuotaPolicies, type QuotaBlock, runPolicyCall } from './operation-quota-admission';
import { evaluatePolicyCodeConditions, PolicyEvaluationNeeded } from '../policies/custom';
import { BROWSER_VERIFY_OPERATION } from '@lobu/connector-sdk';
import { resolveAutomationConnectionVisibilityUserId } from './automation-connection-visibility';
import { connectionBrowserGrant } from '../connectors/browser-resource';
import { type DbClient, getDb } from '../db/client';
import { DEVICE_FEED_READ_ACTION_KEY, SOURCE_FEED_SUBSCRIPTION_METADATA_KEY, isSourceFeedRead, guardedSourceReadScrubAssignments } from '../lib/device-feed-read-protocol';
import { sourceFeedSubscriptions } from '../runs/source-feed-subscriptions';
import { getOperationForConnection } from '../operations/connector-operations';
import type { OperationKind } from '../operations/types';
import { operationCardLabel, supersedeActionEvent } from '../tools/admin/approval-events';
import { ownerReviewAdapter, ownerReviewMatchesClaim, staleReview } from '../operations/owner-review';
import { connectorApprovalMetadata, REQUEST_TITLE_METADATA_KEY } from '../operations/operation-run-card';
import { describeReviewTarget } from '../operations/review-target';
import { type ActionApprovalNotificationContext, notifyActionApprovalNeeded } from '../notifications/triggers';
import { ToolUserError } from '../utils/errors';
import { insertEvent } from '../utils/insert-event';
import { allowlistRefusal, type ConnectorPolicyResult, connectorPolicyNoteSuffix, explainConnectorPolicy, runClearedHold, runsWithoutHold } from './connector-policy';
import { resolvePolicyPrincipal } from './policy-principal';
import { type ActingPrincipal, resolveActingPrincipal, resolveConnectorPolicy, resolveStoredActingPrincipal } from './entity-policy';
import { type PolicyClassifyLookup, storedPolicyClassify } from './policy-classify';
import { lockPolicyConversation, recordConversationOperation, storedPolicyConversation } from './policy-conversation';
import { qualifiedOperationKey } from '../tools/admin/manage_operations/handlers/shared';
import { latestPolicyCodeResults, POLICY_CODE_METADATA_KEY, type PolicyCallFacts, type PolicyCodeLookup, type PolicyCodeResult, storedPolicyCode } from './policy-code';
import type { DestinationLookup } from './destination-audience';
import { compileConnectionRowVisibility } from './connection-visibility';
import { feedDefinitionSelection } from '../connectors/feed-definition-selection';

/** Only the server's connector-to-browser bridge writes this marker. */
export const CONNECTOR_PARENT_RUN_METADATA_KEY = 'connector_parent_run_id';
/**
 * Only operation admission writes this: the verified PAT principal behind the
 * request, kept even when the run's policy principal is a bound agent or an
 * Automation, so every recheck still applies the token's own allowlist.
 */
export const POLICY_PAT_PRINCIPAL_METADATA_KEY = 'policy_pat_principal_id';
/**
 * Only operation admission writes this: a person in the web app made the
 * request (`isPersonInWebApp`), so every recheck keeps connector rules off it.
 */
export const POLICY_PERSON_METADATA_KEY = 'policy_person';

/** The admitting PAT principal recorded on a run; legacy rows have none. */
export function storedPolicyPatPrincipal(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.[POLICY_PAT_PRINCIPAL_METADATA_KEY];
  return typeof value === 'string' && value.startsWith('pat:') ? value : null;
}

type PolicyRun = {
  dry_run: boolean;
  id: number;
  run_type: string;
  status: string;
  approval_status: string;
  claimed_by: string | null;
  connection_id: number | null;
  feed_id: number | null;
  unexpired: boolean;
  connector_key: string | null;
  action_key: string | null;
  action_input: Record<string, unknown> | null;
  policy_principal_kind: string | null;
  policy_principal_id: string | null;
  created_by_user_id: string | null;
  automation_id: number | null;
  parent_run_id: number | null;
  run_metadata: Record<string, unknown> | null;
};

const unavailable = (): ConnectorPolicyResult => ({
  effect: 'deny', ruleIds: [], rules: [], reason: 'unavailable_operation',
});

async function loadPolicyRun(sql: DbClient, organizationId: string, runId: number, lock = false): Promise<PolicyRun | null> {
  const [run] = await sql<PolicyRun>`
    SELECT id, dry_run, run_type, status, approval_status, claimed_by, connection_id, connector_key,
           action_key, action_input, policy_principal_kind, policy_principal_id,
           created_by_user_id, automation_id, parent_run_id, run_metadata, feed_id, expires_at > clock_timestamp() AS unexpired
    FROM runs WHERE id = ${runId} AND organization_id = ${organizationId}
    ${lock ? sql`FOR UPDATE` : sql``}
  `;
  return run ?? null;
}

/**
 * How a run's code conditions are decided: `live` evaluates a missing or stale
 * one (outside any transaction) into `results`; a `claim` sends it back. The
 * default replays the run's last results.
 */
interface RunCodeDecision {
  mode: Exclude<PolicyCodeLookup['mode'], 'replay'>;
  /** The run's stored results, which a live decision adds to; read from the run when absent. */
  results?: PolicyCodeResult[];
}

async function resolvePublicRunPolicy(sql: DbClient, organizationId: string, run: PolicyRun, destination: DestinationLookup | undefined,
  implementationStep = false, edit?: RunInputEdit, code?: RunCodeDecision): Promise<ConnectorPolicyResult> {
  if (run.run_type !== 'action' || run.connection_id == null || !run.action_key) return unavailable();
  const resolved = await getOperationForConnection(organizationId, Number(run.connection_id), run.action_key, sql);
  const mayVerify = resolved?.connection.status === 'pending_auth' && run.action_key === BROWSER_VERIFY_OPERATION
    && await connectionBrowserGrant(organizationId, run.connection_id);
  if (!resolved || (resolved.connection.status !== 'active' && !mayVerify) || resolved.connection.connector_key !== run.connector_key) {
    return unavailable();
  }
  const actor = await resolveStoredActingPrincipal(sql, organizationId, run.policy_principal_kind, run.policy_principal_id);
  return resolveConnectorPolicy({ organizationId, connectionId: Number(run.connection_id), operation: resolved.operation, actor, sql,
    appPrincipalId: storedPolicyPatPrincipal(run.run_metadata), skipCallerAllowlists: implementationStep,
    person: run.run_metadata?.[POLICY_PERSON_METADATA_KEY] === true, input: edit?.input ?? run.action_input, destination,
    classify: edit?.classify ?? { live: false, results: storedPolicyClassify(run.run_metadata) },
    // An approver's edit is decided on the run's last results; its claim decides the edited input fresh.
    code: { mode: edit ? 'replay' : code?.mode ?? 'replay', results: code?.results ?? storedPolicyCode(run.run_metadata),
      facts: async () => { const { now: _now, ...facts } = await runPolicyCall(sql, organizationId, run); return facts; },
      evaluate: (requests, facts) => evaluatePolicyCodeConditions(organizationId, requests, facts),
      sendBack: () => { throw new PolicyEvaluationNeeded(organizationId, Number(run.id)); } } });
}

async function isSourceReadFeedStillReadable(sql: DbClient, organizationId: string, run: PolicyRun): Promise<boolean> {
  const visibility = compileConnectionRowVisibility({ organizationId, principal: run.created_by_user_id }, 'c');
  const feeds = await sql`
    SELECT f.id FROM feeds f JOIN connections c ON c.id = f.connection_id AND c.organization_id = f.organization_id
    JOIN LATERAL (${feedDefinitionSelection(sql)}) d ON true
    WHERE f.id = ${run.feed_id} AND f.organization_id = ${organizationId} AND f.connection_id = ${run.connection_id}
      AND f.status = 'active' AND f.deleted_at IS NULL
      AND c.connector_key = ${run.connector_key} AND c.status = 'active' AND c.deleted_at IS NULL
      ${sql.unsafe(visibility)}
      AND d.feeds_schema->f.feed_key->'operations' ? 'read'
  `;
  return feeds.length > 0;
}

// Current source visibility and policy for a source-read run's stored requester.
async function resolveSourceReadAccess(sql: DbClient, organizationId: string, run: PolicyRun): Promise<ConnectorPolicyResult> {
  const actor = await resolveStoredActingPrincipal(sql, organizationId, run.policy_principal_kind, run.policy_principal_id);
  if (!actor.ownerResolved) return unavailable();
  if (run.run_metadata?.[SOURCE_FEED_SUBSCRIPTION_METADATA_KEY] === true) {
    const subscriptions = run.feed_id == null ? [] : await sourceFeedSubscriptions(sql, organizationId, Number(run.feed_id), Number(run.automation_id));
    if (subscriptions[0]?.principal !== run.created_by_user_id) return unavailable();
  }
  if (actor.kind === 'automation') {
    const visibilityUserId = await resolveAutomationConnectionVisibilityUserId({ organizationId, userId: null, actingAutomationId: run.automation_id }, sql);
    if (visibilityUserId !== run.created_by_user_id || !visibilityUserId) return unavailable();
    const policy = await resolveConnectorPolicy({ skipCallerAllowlists: true, organizationId, connectionId: Number(run.connection_id), actor,
      operation: { connector_key: run.connector_key ?? '', operation_key: DEVICE_FEED_READ_ACTION_KEY, kind: 'read' }, sql });
    // Source reads require current Auto authority and have no approval flow.
    // Return a veto so browser implementation steps cannot inherit an Ask.
    if (!runsWithoutHold(policy.effect)) return { ...policy, effect: 'deny' };
  }
  return await isSourceReadFeedStillReadable(sql, organizationId, run)
    ? { effect: 'auto', ruleIds: [], rules: [], reason: 'parent_approval' } : unavailable();
}
// Recovery checks source visibility and current policy without reviving the old
// timed run or inheriting its authority for a new Chrome operation.
export async function sourceReadRecoveryAllowed(organizationId: string, runId: number): Promise<boolean> {
  const sql = getDb();
  const run = await loadPolicyRun(sql, organizationId, runId);
  return !!run && run.action_key === DEVICE_FEED_READ_ACTION_KEY && isSourceFeedRead(run.run_metadata)
    && runsWithoutHold((await resolveSourceReadAccess(sql, organizationId, run)).effect);
}

/** An approver's edited input, decided before it replaces the stored one. */
interface RunInputEdit {
  input: Record<string, unknown>;
  /** Seeded with the stored results; `live` only outside any transaction. */
  classify: PolicyClassifyLookup;
}

/** Resolve execution authority from persisted provenance, never from the worker's input. */
export async function resolveRunConnectorPolicy(params: {
  organizationId: string;
  runId: number;
  sql?: DbClient;
  /** Who sees the stored input's destination; `live` only outside any transaction. */
  destination?: DestinationLookup;
  /** Decide a held public action's edited input instead of the stored one. */
  edit?: RunInputEdit;
  /** Decide the run's own code conditions fresh; a parent's are always replayed. */
  code?: RunCodeDecision;
}): Promise<ConnectorPolicyResult | null> {
  const sql = params.sql ?? getDb();
  const run = await loadPolicyRun(sql, params.organizationId, params.runId);
  if (!run) return unavailable();
  if (run.action_key === DEVICE_FEED_READ_ACTION_KEY && isSourceFeedRead(run.run_metadata)) {
    if (run.run_type !== 'action' || run.parent_run_id !== null || !['pending', 'running'].includes(run.status)
      || !['auto', 'approved'].includes(run.approval_status)
      || !run.unexpired) return unavailable();
    return resolveSourceReadAccess(sql, params.organizationId, run);
  }
  // This reserved action is the transport for an already-authorized source feed
  // read. It is deliberately absent from the public connector action catalog.
  if (run.run_type === 'action' && run.action_key === DEVICE_FEED_READ_ACTION_KEY
    && run.policy_principal_kind === null && run.parent_run_id === null) return null;

  const parentMarker = run.run_metadata?.[CONNECTOR_PARENT_RUN_METADATA_KEY];
  if (parentMarker === undefined) return resolvePublicRunPolicy(sql, params.organizationId, run, params.destination, false, params.edit, params.code);
  if (params.edit) return unavailable();
  if (!Number.isSafeInteger(parentMarker) || Number(parentMarker) !== Number(run.parent_run_id)
    || Number(parentMarker) >= Number(run.id) || Number(parentMarker) < 1) return unavailable();
  const parent = await loadPolicyRun(sql, params.organizationId, Number(parentMarker));
  if (!parent || parent.status !== 'running' || !['auto', 'approved'].includes(parent.approval_status)) return unavailable();

  // Sync has collection authority rather than a fabricated public operation.
  // Public action parents retain the exact requester who originally admitted them.
  const actor = parent.run_type === 'sync'
    ? await resolveActingPrincipal(sql, {
        organizationId: params.organizationId,
        userId: parent.created_by_user_id,
        sessionAutomationId: parent.automation_id,
      })
    : await resolveStoredActingPrincipal(sql, params.organizationId, parent.policy_principal_kind, parent.policy_principal_id);
  if (!actor.ownerResolved || run.policy_principal_kind !== actor.kind || run.policy_principal_id !== actor.id) return unavailable();
  if (parent.run_type === 'action') {
    // A running parent was admitted at its own claim: replay what decided it.
    const parentPolicy = await resolveRunConnectorPolicy({ ...params, runId: Number(parent.id), sql, code: undefined });
    if (!parentPolicy || parentPolicy.effect === 'deny') return parentPolicy ?? unavailable();
  } else if (parent.run_type !== 'sync') return unavailable();

  // The parent's own admission already applied the caller allowlist; its
  // implementation steps (e.g. Chrome navigate) are not caller-named actions.
  // The step's own code conditions are decided like any run's: evaluated
  // before it was created, and checked for freshness at its claim.
  const childPolicy = await resolvePublicRunPolicy(sql, params.organizationId, run, params.destination, true, undefined, params.code);
  if (childPolicy.effect === 'deny') return childPolicy;
  // The running parent already received authority for its implementation steps.
  // A new Ask does not interrupt each scroll; an explicit child Block still vetoes.
  return { effect: 'auto', ruleIds: childPolicy.ruleIds, rules: childPolicy.rules, reason: 'parent_approval' };
}

/**
 * Evaluate every policy file a run's claim needs, outside any transaction: the
 * code conditions of its permission rules, then its custom usage limits. Each
 * result is stored on the run with the hash of its inputs, and the claim only
 * checks that they are still fresh.
 */
export async function evaluateRunPolicies(organizationId: string, runId: number): Promise<void> {
  const sql = getDb();
  const [run] = await sql<{ run_metadata: Record<string, unknown> | null }>`
    SELECT run_metadata FROM runs WHERE id = ${runId} AND organization_id = ${organizationId}`;
  if (run) {
    const results = storedPolicyCode(run.run_metadata);
    const stored = results.length;
    await resolveRunConnectorPolicy({ organizationId, runId, sql, code: { mode: 'live', results } });
    if (results.length > stored) {
      await sql`UPDATE runs SET run_metadata = coalesce(run_metadata, '{}') || ${sql.json({ [POLICY_CODE_METADATA_KEY]: latestPolicyCodeResults(results) })}::jsonb
        WHERE id = ${runId} AND organization_id = ${organizationId}`;
    }
  }
  await evaluateRunQuotaPolicies(organizationId, runId);
}

/**
 * Evaluate the code conditions of a connector's implementation step (a browser
 * step) before its run exists, outside any transaction. Such a run is created
 * and claimed in one transaction, so it is created with these results
 * (`POLICY_CODE_METADATA_KEY`) and its claim only checks they are still fresh.
 * `facts` must be what the run will store: its claim re-reads them. The step's
 * declared kind comes with them, for the run to keep.
 */
export async function evaluateStepCodeConditions(params: {
  organizationId: string;
  connectionId: number;
  actionKey: string;
  actor: ActingPrincipal;
  facts: Omit<PolicyCallFacts, "target">;
}): Promise<{ kind?: OperationKind; code: PolicyCodeResult[] }> {
  const sql = getDb();
  const resolved = await getOperationForConnection(params.organizationId, params.connectionId, params.actionKey, sql);
  if (!resolved) return { code: [] };
  const results: PolicyCodeResult[] = [];
  await resolveConnectorPolicy({ organizationId: params.organizationId, connectionId: params.connectionId, operation: resolved.operation,
    actor: params.actor, sql, skipCallerAllowlists: true, input: params.facts.input,
    code: { mode: 'live', results, facts: async () => params.facts,
      evaluate: (requests, facts) => evaluatePolicyCodeConditions(params.organizationId, requests, facts) } });
  return { kind: resolved.operation.kind, code: latestPolicyCodeResults(results) };
}

/**
 * Ask the connector who sees a run's stored destination, before a transaction
 * takes the run's lock. Only consulted when an audience rule could change the
 * decision; pass the result to {@link applyRunConnectorPolicyAtClaim}.
 */
export async function classifyRunDestination(organizationId: string, runId: number): Promise<DestinationLookup> {
  const destination: DestinationLookup = { live: true, seen: [] };
  await resolveRunConnectorPolicy({ organizationId, runId, destination });
  return { live: false, seen: destination.seen };
}

/** Run inside the caller's claim transaction, before any external execution. */
export async function applyRunConnectorPolicyAtClaim(params: {
  organizationId: string;
  runId: number;
  sql: DbClient;
  /** Inline runs were claimed on creation; only that same owner may park them. */
  claimedBy?: string;
  deferEmptyQuotaReceipt?: () => void;
  /** From {@link classifyRunDestination}; never a live lookup inside the lock. */
  destination?: DestinationLookup;
}): Promise<boolean> {
  const { sql, organizationId, runId } = params;
  const run = await loadPolicyRun(sql, organizationId, runId, true);
  if (!run || (run.status !== 'pending' &&
    !(run.status === 'running' && params.claimedBy !== undefined && run.claimed_by === params.claimedBy))) return false;
  if (!['auto', 'approved'].includes(run.approval_status)) return false;
  // Lock order: run row, conversation row, counters. Holding the conversation
  // before anything reads it means a concurrent claim in the same conversation
  // decides after this one commits, on the operations this one recorded.
  const conversation = storedPolicyConversation(run.run_metadata);
  if (conversation) await lockPolicyConversation(sql, organizationId, conversation);
  // The run's row is locked: replay what was classified before, never call out.
  // A code condition is re-checked against the conversation as it is now, and
  // a stale result sends the claim back to be evaluated outside the lock.
  const policy = await resolveRunConnectorPolicy({ ...params, destination: { live: false, seen: params.destination?.seen ?? [] },
    code: { mode: 'claim' } }).catch((err) => {
      // A worker runs only the connector's own actions, which need no API
      // description: one that is missing is gone, not briefly unavailable.
      if (params.claimedBy === undefined && err instanceof ToolUserError && err.code === 'UPSTREAM_UNAVAILABLE') return unavailable();
      throw err;
    });
  if (policy === null) return true;
  let quotaRefusal: string | undefined;
  let quotaCard: QuotaBlock['quota'];
  const cleared = runClearedHold(policy.effect, run);
  const adapter = ownerReviewAdapter(run.connector_key, run.action_key);
  // A newly imposed hold needs a new provider snapshot outside this lock.
  // An existing decision must still bind the exact dispatch and current owner.
  const needsReview = adapter && policy.effect !== 'deny' && (!cleared ||
    (run.approval_status === 'approved'
      ? !await ownerReviewMatchesClaim(sql, adapter, organizationId, run)
      : run.run_metadata?.owner_review != null));
  if (cleared && !needsReview) {
    if (policy.reason === 'parent_approval' || run.dry_run) return true;
    const span = createSpan('operation.quota.admission', {
      'lobu.operation.claim_path': params.claimedBy ? 'inline' : 'worker',
    });
    try {
      const admitted = await admitOperationQuota(sql, organizationId, run, params.deferEmptyQuotaReceipt, span);
      span?.setAttribute('lobu.operation.admitted', admitted === true);
      // The operation joins its conversation as it is admitted, before any
      // output exists, so a later call that could carry it sees it at its own claim.
      if (admitted === true && conversation && run.connector_key && run.action_key) {
        await recordConversationOperation(sql, organizationId, conversation,
          qualifiedOperationKey(run.connector_key, run.action_key), Number(run.id));
      }
      if (typeof admitted === 'boolean') return admitted;
      quotaRefusal = admitted.refused;
      quotaCard = admitted.quota;
    } catch (err) {
      span?.setAttribute('lobu.operation.lock_timeout', (err as { code?: string }).code === '55P03');
      span?.setAttribute('lobu.operation.policy_evaluation_needed', err instanceof PolicyEvaluationNeeded);
      throw err;
    } finally {
      span?.end();
    }
  }
  // An unconfirmed Check reaching a claim was admitted under a laxer policy.
  // Its requester is no longer in the loop, so it parks for a person.

  // An unreadable usage limit, or a failing custom one under Block, settles the
  // run like a Block, never retried by the next claim.
  const blocked = policy.effect === 'deny' || quotaRefusal !== undefined || !!needsReview;
  const message = needsReview ? staleReview : quotaRefusal ?? (blocked
    ? policy.reason === 'allowlist' && run.action_key
      ? allowlistRefusal(run.action_key)
      : `Current policy blocks this operation${connectorPolicyNoteSuffix(policy)}`
    : `Current policy requires human approval before this operation can run${connectorPolicyNoteSuffix(policy)}`);
  const [changed] = await sql`
    UPDATE runs SET approval_status = ${blocked ? 'rejected' : 'pending'},
      status = ${blocked ? 'cancelled' : 'pending'}, error_message = ${blocked ? message : null},
      completed_at = ${blocked ? sql`current_timestamp` : null},
      expires_at = CASE WHEN activation_kind IS NOT NULL OR ${blocked} THEN expires_at ELSE NULL END,
      claimed_by = ${blocked ? sql`claimed_by` : null},
      claimed_at = ${blocked ? sql`claimed_at` : null},
      last_heartbeat_at = ${blocked ? sql`last_heartbeat_at` : null},
      ${guardedSourceReadScrubAssignments(sql, blocked)}
    WHERE id = ${runId} AND organization_id = ${organizationId}
      AND status = ${run.status} AND approval_status IN ('auto', 'approved')
    RETURNING id
  `;
  if (!changed) return false;
  const resolved = !blocked && run.connection_id !== null && run.action_key
    ? await getOperationForConnection(organizationId, Number(run.connection_id), run.action_key, sql)
    : null;
  if (!blocked && !resolved) throw new Error('Approval operation became unavailable during policy recheck');
  const connectionName = resolved?.connection.display_name ?? run.connector_key ?? 'Connection';
  const target = resolved
    ? await describeReviewTarget(sql, resolved.connection.connector_key, {
      organizationId, connectionId: resolved.connection.id, inputSchema: resolved.operation.input_schema, input: run.action_input ?? {},
    }, { principalKind: run.policy_principal_kind, principalId: run.policy_principal_id, userId: run.created_by_user_id })
    : null;
  const storedTitle = run.run_metadata?.[REQUEST_TITLE_METADATA_KEY];
  const requestTitle = typeof storedTitle === 'string' ? storedTitle : null;
  const status = blocked ? 'rejected' : 'pending_approval';
  const title = (operation: string) => `${operation} — ${blocked ? 'blocked by policy' : 'pending approval'}`;
  const policyExplanation = explainConnectorPolicy(quotaRefusal || needsReview ? { ...policy, effect: 'deny' } : policy, await resolvePolicyPrincipal(sql, organizationId,
    { kind: run.policy_principal_kind, id: run.policy_principal_id }));
  const metadata = {
    policy: policyExplanation,
    ...(resolved ? connectorApprovalMetadata(connectionName, resolved.operation, run.action_input ?? {}, target) : {}),
    ...(quotaCard ? { quota: quotaCard } : {}),
    ...(requestTitle ? { [REQUEST_TITLE_METADATA_KEY]: requestTitle } : {}),
  };
  let cardId = await supersedeActionEvent(runId, organizationId, status, title, message, metadata, null, sql);
  if (cardId === undefined) {
    // Delegated browser steps normally have no separate ledger card. A policy
    // veto still needs a durable explanation alongside its terminal run.
    const event = await insertEvent({
      entityIds: [], organizationId, originId: `run_${runId}_${status}`,
      title: title(operationCardLabel({ operation_name: resolved?.operation.name }, run.action_key)),
      content: message, semanticType: 'operation', runId,
      connectorKey: run.connector_key, connectionId: run.connection_id,
      automationId: run.automation_id == null ? null : Number(run.automation_id),
      interactionType: 'approval', interactionStatus: blocked ? 'rejected' : 'pending',
      interactionInput: isSourceFeedRead(run.run_metadata) ? null : run.action_input,
      metadata: { ...metadata, ...(resolved ? { operation_name: resolved.operation.name } : {}), status, run_id: runId, action_key: run.action_key, operation_key: run.action_key },
    }, { sql });
    cardId = Number(event.id);
  }
  if (resolved) {
    // The run lock admits this transition once. Persist inbox + delivery work
    // on this transaction too, so a crash cannot leave a silent pending Ask.
    const context = run.run_metadata?.approval_notification as ActionApprovalNotificationContext | undefined;
    await notifyActionApprovalNeeded({
      ...context,
      orgId: organizationId, runId, eventId: cardId,
      actionKey: resolved.operation.operation_key,
      connectionName,
      requesterUserId: context?.requesterUserId ?? run.created_by_user_id,
      operation: { name: resolved.operation.name, input: run.action_input ?? {}, target: target?.label ?? null, policy: policyExplanation, requestTitle },
    }, sql);
  }
  return false;
}
