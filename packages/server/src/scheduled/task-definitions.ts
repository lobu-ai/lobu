/**
 * Durable tasks that may be inserted inside an existing domain transaction.
 *
 * Keeping this manifest separate from the scheduler instance lets domain
 * writers commit their row and handoff atomically without accepting arbitrary
 * task names. Boot registration and enqueue sites import the same definition,
 * so adding another transactional task is an explicit platform change.
 */
export const WORKSPACE_EVENT_ACTIVATION_TASK = 'activate-workspace-event';
export const INTERACTIVE_EVENT_CARD_REFRESH_TASK =
  'refresh-interactive-event-card';
export const NOTIFICATION_DELIVERY_TASK = 'deliver-notification';
export const NOTIFICATION_DELIVERY_TASK_QUEUE =
  `task:${NOTIFICATION_DELIVERY_TASK}`;
export const AUTOMATION_REACTION_TASK = 'automation-reaction';
export const AUTOMATION_DIGEST_TASK = 'automation-digest';
export const ENTITY_APPROVAL_TASK = 'entity-approval';
export const AUTOMATION_SCRIPT_TASK = 'automation-script';
export const AUTOMATION_PREPARATION_TASK = 'automation-preparation';
export const SOURCE_FEED_LISTENER_TASK = 'source-feed-listener';
export const WORKSPACE_PURGE_TASK = 'workspace-purge';
/** Wake an agent with a prompt; scheduled follow-ups and operation outcomes. */
export const WAKE_AGENT_TASK = 'wake_agent';
/**
 * `run_metadata` key on an approved gateway-executed action run parked for a
 * later re-admission. Such a run is pending but belongs to its retry task, so
 * worker polls never claim it. Read before any writer sets it, so every replica
 * honors the marker before one can produce it.
 */
export const ADMISSION_RETRY_METADATA_KEY = 'admission_retry';
/** Re-admit an approved gateway run whose usage-limit counters stayed busy. */
export const OPERATION_ADMISSION_RETRY_TASK = 'operation-admission-retry';
const OPERATION_ADMISSION_RETRY_TASK_QUEUE = `task:${OPERATION_ADMISSION_RETRY_TASK}`;
/**
 * Minutes before each re-admission of an approved gateway run whose
 * usage-limit counters stayed busy through every lock retry.
 */
export const ADMISSION_RETRY_BACKOFF_MINUTES = [1, 4, 15] as const;
/** One re-admission attempt of one parked run. */
export interface AdmissionRetryTaskPayload {
  organizationId: string;
  runId: number;
  attempt: number;
}
/**
 * `run_metadata` key on an action run whose Standard Webhooks delivery the
 * gateway sender owns (operations/standard-webhook-delivery.ts). Between
 * attempts the run is pending but belongs to its attempt task, so worker polls
 * never claim it: only the gateway may resolve the destination's credentials.
 */
export const STANDARD_WEBHOOK_DELIVERY_METADATA_KEY = 'standard_webhook_delivery';
/** One HTTP attempt of one Standard Webhooks delivery. */
export const STANDARD_WEBHOOK_DELIVERY_TASK = 'standard-webhook-delivery';
const STANDARD_WEBHOOK_DELIVERY_TASK_QUEUE = `task:${STANDARD_WEBHOOK_DELIVERY_TASK}`;
export interface StandardWebhookDeliveryTaskPayload {
  organizationId: string;
  runId: number;
  attempt: number;
}
/** Anonymous daily install ping (telemetry/install-ping.ts). */
export const INSTALL_PING_TASK = 'install-telemetry-ping';
const INSTALL_PING_TASK_QUEUE = `task:${INSTALL_PING_TASK}`;
/** Daily cleanup of OAuth tokens that ended more than 30 days ago. */
export const SWEEP_ENDED_OAUTH_TOKENS_TASK = 'sweep-ended-oauth-tokens';
const SWEEP_ENDED_OAUTH_TOKENS_TASK_QUEUE = `task:${SWEEP_ENDED_OAUTH_TOKENS_TASK}`;
const WORKSPACE_PURGE_TASK_QUEUE = `task:${WORKSPACE_PURGE_TASK}`;
const SOURCE_FEED_LISTENER_TASK_QUEUE = `task:${SOURCE_FEED_LISTENER_TASK}`;
export const AUTOMATION_REACTION_TASK_QUEUE =
  `task:${AUTOMATION_REACTION_TASK}`;
export const AUTOMATION_DIGEST_TASK_QUEUE =
  `task:${AUTOMATION_DIGEST_TASK}`;
export const AUTOMATION_SCRIPT_TASK_QUEUE =
  `task:${AUTOMATION_SCRIPT_TASK}`;

/**
 * New task handlers that can be enqueued before every old pod has drained need
 * their own queue lane. An old pod works the shared `task` lane and would
 * otherwise claim an unknown task name, consuming its genuine-failure budget
 * during a rolling deploy. Existing task names stay on the shared lane.
 */
export function taskQueueName(name: string): string {
  if (name === AUTOMATION_PREPARATION_TASK) return `task:${AUTOMATION_PREPARATION_TASK}`;
  if (name === ENTITY_APPROVAL_TASK) return `task:${ENTITY_APPROVAL_TASK}`;
  if (name === SOURCE_FEED_LISTENER_TASK) {
    return SOURCE_FEED_LISTENER_TASK_QUEUE;
  }
  if (name === NOTIFICATION_DELIVERY_TASK) {
    return NOTIFICATION_DELIVERY_TASK_QUEUE;
  }
  if (name === AUTOMATION_SCRIPT_TASK) {
    return AUTOMATION_SCRIPT_TASK_QUEUE;
  }
  if (name === AUTOMATION_DIGEST_TASK) {
    return AUTOMATION_DIGEST_TASK_QUEUE;
  }
  if (name === WORKSPACE_PURGE_TASK) {
    return WORKSPACE_PURGE_TASK_QUEUE;
  }
  if (name === INSTALL_PING_TASK) {
    return INSTALL_PING_TASK_QUEUE;
  }
  if (name === SWEEP_ENDED_OAUTH_TOKENS_TASK) {
    return SWEEP_ENDED_OAUTH_TOKENS_TASK_QUEUE;
  }
  if (name === OPERATION_ADMISSION_RETRY_TASK) {
    return OPERATION_ADMISSION_RETRY_TASK_QUEUE;
  }
  if (name === STANDARD_WEBHOOK_DELIVERY_TASK) {
    return STANDARD_WEBHOOK_DELIVERY_TASK_QUEUE;
  }
  return name === AUTOMATION_REACTION_TASK
    ? AUTOMATION_REACTION_TASK_QUEUE
    : 'task';
}

export function isTransactionalTaskName(name: string): boolean {
  return (
    name === ENTITY_APPROVAL_TASK ||
    name === WORKSPACE_EVENT_ACTIVATION_TASK ||
    name === INTERACTIVE_EVENT_CARD_REFRESH_TASK ||
    name === AUTOMATION_REACTION_TASK ||
    name === AUTOMATION_DIGEST_TASK ||
    name === NOTIFICATION_DELIVERY_TASK ||
    name === AUTOMATION_SCRIPT_TASK ||
    name === AUTOMATION_PREPARATION_TASK ||
    name === SOURCE_FEED_LISTENER_TASK ||
    name === WORKSPACE_PURGE_TASK ||
    name === WAKE_AGENT_TASK ||
    name === OPERATION_ADMISSION_RETRY_TASK ||
    name === STANDARD_WEBHOOK_DELIVERY_TASK
  );
}
