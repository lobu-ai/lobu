/**
 * The daemon arm for an agent turn: one conversation turn as one isolate job.
 *
 * There is no separate executor. The turn is an `ExecutorJob` mode, so it runs
 * through `selectExecutor` exactly as a connector does and inherits that lane's
 * egress dispatcher, credential vault, wall clock, memory limit and log budget.
 * What this module adds is only the envelope: the guest bundle, the allowlist,
 * and reporting the result.
 */

import {
  classifyErrorMessage,
  createChildSpan,
  initTracing,
  recordError,
  runInSpanContext,
  SpanStatusCode,
  traceparentHeader,
} from '@lobu/core';
import {
  AGENT_TURN_BRIDGE_BYTES,
  AGENT_TURN_INPUT_MAX,
  type AgentTurnPollPayload,
  type AgentTurnToolEvent,
  type CompleteAgentTurnResponse,
  type PollResponse,
  TURN_DELTA_MAX_CHARS,
  TURN_TOOL_EVENT_QUEUE_MAX,
} from '@lobu/core/contracts/worker/protocol';
import { agentGuestBundle } from '../agent-turn/bundle.js';
import { withPdfText } from '../agent-turn/pdf-text.js';
import type { HeartbeatResponse } from '@lobu/core/contracts/worker/protocol';
import type {
  AgentTurnEvent,
  AgentTurnGatewayTool,
  AgentTurnMediaTool,
  AgentTurnSteer,
  RuntimeExecRequest,
  RuntimeExecResult,
} from '../agent-turn/types.js';
import { selectExecutor } from '../executor/select.js';
import type { ExecutorConfig } from './executor.js';
import { type LaneClient, trimTrailingSlashes, WorkerHttpError } from './client.js';
import { log } from './log.js';
import { completeAgentTurnOnce } from './terminal-delivery.js';

/**
 * How often a streaming turn pushes what it has produced.
 *
 * This is the DELTA cadence, deliberately separate from the liveness heartbeat
 * (30s in production, shared with five other lanes). A reply delivered in 30s
 * clumps is not streaming, and lowering the shared interval to fix that would
 * multiply heartbeat write load across every lane that does not need it. Only
 * a turn that is actively producing text beats this often, and each beat is
 * the same request the liveness beat would have made.
 */
const TURN_DELTA_FLUSH_MS = 400;

/**
 * Heap cap for one agent turn's isolate. The fleet runs many turns beside each
 * other, so the connector default (512 MB) would let a few runaway turns take
 * the whole pod. The worst measured turn (history at its 4 MB cap) peaked at a
 * 63 MB heap; a light one at 15 MB. 256 MB is four times that worst case.
 */
const AGENT_TURN_ISOLATE_MEMORY_MB = 256;

/**
 * How many batches the pre-completion drain will push before giving up.
 *
 * A bound, not a budget for the whole reply: the terminal `finalText` is
 * authoritative and repairs anything left behind, so waiting longer here buys
 * a cosmetic improvement at the cost of the completion the client is blocked
 * on.
 */
const TURN_DELTA_DRAIN_BATCHES = 4;

function isAgentTurnPayload(value: unknown): value is AgentTurnPollPayload {
  return !!value && typeof value === 'object' && 'turn' in value;
}

function ensureWorkerTracing(): void {
  const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!otlpEndpoint) return;
  initTracing({
    serviceName: 'lobu-worker',
    serviceVersion: process.env.APP_GIT_SHA,
    otlpEndpoint,
  });
}

export async function executeAgentTurnRun(
  client: LaneClient,
  job: PollResponse,
  env: Record<string, string | undefined>,
  cfg: ExecutorConfig
): Promise<{ itemsCollected: number; error?: string }> {
  let span: ReturnType<typeof createChildSpan> = null;
  try {
    ensureWorkerTracing();
    const traceparent = traceparentHeader(
      (job as { traceparent?: unknown }).traceparent
    );
    if (traceparent) {
      span = createChildSpan('agent_turn', traceparent, {
        'lobu.run_id': String(job.run_id ?? ''),
        // The run's owning org, as the gateway's request spans carry it, so a
        // failed turn counts toward the issue's affected orgs.
        ...(job.organization_id ? { 'lobu.org_id': job.organization_id } : {}),
      });
    }
  } catch (error) {
    // Telemetry is optional. A missing exporter must not fail a claimed turn.
    log.info('[agent-turn] Tracing unavailable; continuing without a span:', error);
  }

  try {
    const result = await runInSpanContext(span, () => runAgentTurn(client, job, env, cfg));
    // The gateway's typed receipt is authoritative, including a cancellation
    // that raced the worker's completion. Keep this internal to tracing.
    const { terminalStatus, ...outcome } = result;
    const status = terminalStatus ?? (outcome.error ? 'failed' : 'completed');
    span?.setAttribute('lobu.run_status', status);
    if (status === 'failed') {
      // Classify the failure text once, here, so it groups and routes by its
      // catalog code rather than by prose.
      const message = outcome.error ?? 'Agent turn failed';
      recordError(span, {
        name: 'AgentTurnError',
        message,
        code: classifyErrorMessage(message),
      });
    } else if (status !== 'cancelled') {
      span?.setStatus({ code: SpanStatusCode.OK });
    }
    return outcome;
  } catch (error) {
    span?.setAttribute('lobu.run_status', 'failed');
    recordError(span, error);
    throw error;
  } finally {
    span?.end();
  }
}

interface AgentTurnExecutionResult {
  itemsCollected: number;
  error?: string;
  terminalStatus?: CompleteAgentTurnResponse['status'];
}

async function runAgentTurn(
  client: LaneClient,
  job: PollResponse,
  env: Record<string, string | undefined>,
  cfg: ExecutorConfig
): Promise<AgentTurnExecutionResult> {
  const runId = job.run_id;
  if (!runId) return { itemsCollected: 0, error: 'agent turn run missing its run id' };

  // The attempt identity every report carries: the gateway refuses (409) a
  // report whose credential no longer names the run's current attempt, which is
  // how a stalled attempt learns the reaper re-queued its turn.
  const turnCredential = job.credentials?.accessToken;
  const fail = async (error: string, trailing?: AgentTurnToolEvent[]) => {
    try {
      const receipt = await completeAgentTurnOnce(client, {
        run_id: runId,
        worker_id: client.id,
        ...(turnCredential ? { turn_credential: turnCredential } : {}),
        status: 'failed',
        error,
        // Whatever evidence was retained rides the failure, so the server holds
        // the prefix that explains the turn. Bounded by construction (the queue
        // below never exceeds the cap); the overflow error names what did not fit.
        ...(trailing?.length ? { turn_tool_events: trailing } : {}),
        exit_reason: 'error_message',
      });
      return { itemsCollected: 0, terminalStatus: receipt.status, ...(receipt.status === 'completed' ? {} : { error }) };
    } catch (deliveryError) {
      // The outer executor must not replace this failure's evidence with a
      // second terminal payload describing only the transport error.
      log.info(`[agent-turn] run ${runId} failure delivery uncertain:`, deliveryError);
      return { itemsCollected: 0, error };
    }
  };

  // The run is already claimed, so a rejected envelope must be REPORTED, not
  // returned: a local return leaves the turn parked until the stale sweep.
  const payload = job.payload;
  if (!isAgentTurnPayload(payload)) {
    return fail('agent turn run received a non-turn payload envelope');
  }
  const turn = payload.turn;
  const runtimeGatewayUrl = turn.tools?.remote_runtime ? turn.tools.gateway_url : undefined;
  if (!job.credentials?.accessToken) {
    return fail('agent turn run arrived without its provider credential');
  }

  let toolCalls = 0;
  // Text the guest has produced that the SERVER has not acknowledged yet.
  //
  // Incremental, because that is what every renderer of a `thread_response`
  // delta does with it — the API renderer broadcasts the span and the SPA
  // appends it. A cumulative snapshot down the same path renders as the
  // reply repeated back to itself.
  //
  // Nothing leaves this queue until the server names its sequence in the
  // heartbeat's ack, so a beat that fails or is fenced out re-sends the same
  // span rather than dropping it. The server's own sequence fence makes the
  // duplicate a no-op, which is what lets a retry be safe.
  let pending = '';
  // The batch currently in flight, and the sequence it was sent under. A retry
  // reuses BOTH: a new sequence for the same text would be a second span the
  // server's fence has no reason to refuse.
  let inFlight: { text: string; sequence: number } | null = null;
  let deltaSequence = 0;
  let sending = false;
  // Tool traces waiting for the next beat, oldest first.
  //
  // Bounded and fail-closed: a trace is mandatory external-effect evidence,
  // not a view the turn may shed. The queue (plus the batch in flight) never
  // exceeds `TURN_TOOL_EVENT_QUEUE_MAX`; a turn that would need more latches
  // `toolReceiptOverflow` and fails honestly instead of silently dropping the
  // oldest (the previous `shift()`) or the newest (the previous tail slice).
  let toolEvents: AgentTurnToolEvent[] = [];
  // Traces handed to a beat that has not answered yet. A beat is fire-and-
  // forget from the delta timer, so one can still be in flight when the turn
  // completes; these come back rather than vanishing in that window.
  let tracesInFlight: AgentTurnToolEvent[] = [];
  /**
   * Latched when the turn produces more unacknowledged tool traces than the
   * retained receipt capacity holds. The first trace that did not fit is named
   * (its call id and tool), with how many traces could not be retained after
   * it. Once latched the turn cannot complete: the evidence prefix stays
   * queued for the failure report, and the error states that external effects
   * past it are unknown.
   */
  let toolReceiptOverflow: { toolCallId: string; name: string; dropped: number } | null = null;
  /** The delta timer's most recent beat, awaited before the turn completes. */
  let beatInFlight: Promise<void> = Promise.resolve();
  /** Arguments of the calls still running, by call id, for the trace their end produces. */
  const toolArgs = new Map<string, unknown>();

  /**
   * Send the next batch, if there is one and none is already in flight.
   *
   * Serial by construction (`sending`): two batches in parallel would race to
   * the same run row and the loser's span would be fenced out and — because
   * its ack would still name its own sequence — retired unwritten. One batch,
   * one ack, then the next.
   */
  const flushDelta = async (): Promise<void> => {
    if (sending) return;
    if (!inFlight) {
      if (!pending) {
        // Nothing to say about the text, but a tool may have finished. That
        // still rides a beat — just without a delta.
        if (toolEvents.length === 0) return;
      } else {
        // Bounded per batch, never per reply: the text this cap holds back
        // stays in `pending` and rides the next batch. Slicing the HEAD is what
        // makes that true — the tail is the part not sent yet.
        const text = pending.slice(0, TURN_DELTA_MAX_CHARS);
        pending = pending.slice(text.length);
        inFlight = { text, sequence: (deltaSequence += 1) };
      }
    }
    sending = true;
    const batch = inFlight;
    // Taken before the await so a trace arriving mid-flight queues for the
    // next beat rather than being dropped by the reset below. Held in
    // `tracesInFlight` rather than simply dropped: the completion below is what
    // ends the run's `running` status, and a beat still in flight when that
    // lands loses the server's lease fence. Returning them makes the trace the
    // completion's to deliver instead of nobody's.
    const traces = toolEvents;
    toolEvents = [];
    tracesInFlight = traces;
    try {
      const ack = await client.heartbeat(
        runId,
        { items_collected_so_far: deltaSequence },
        undefined,
        batch ?? undefined,
        traces.length > 0 ? traces : undefined,
        turnCredential
      );
      // Retire the batch only on a positive ack for ITS sequence. `published:
      // false` is an ack too — an already-passed sequence is an answer, and
      // there is nothing more the worker can do about it. No ack at all (an
      // older gateway, or a publish that threw) keeps the text queued for the
      // next beat.
      if (batch && ack?.turn_delta_ack?.sequence === batch.sequence) inFlight = null;
      if (ack?.continue === false) stopTurn(ack.stop_reason);
      queueSteering(ack?.steer);
      // The beat was answered, but its traces are the server's only when the
      // server says so: `turn_tool_ack.received` names how many of the sent
      // traces it durably stored. Anything unacknowledged stays queued for the
      // next beat (or the completion below) instead of being dropped — a
      // liveness-only beat carries no ack and retires nothing.
      const received = ack?.turn_tool_ack?.received;
      if (received !== undefined && received >= traces.length) {
        tracesInFlight = [];
      } else if (received !== undefined && received > 0) {
        tracesInFlight = traces.slice(received);
      }
    } catch (err) {
      // The batch stays in flight and is re-sent under the same sequence, and
      // so do the traces — but only back onto the queue, never re-sent here.
      // Whatever is still queued when the turn ends rides the completion,
      // which is the one write that cannot lose the lease fence to itself.
      log.debug('[agent-turn] delta beat failed:', err);
      stopIfSuperseded(err);
    } finally {
      // Anything this beat could not retire goes back to the front of the
      // queue: it is older than whatever arrived while the beat was in flight.
      // Never truncated silently: the push-time capacity check below keeps the
      // retained total within the cap, so an excess here is a bookkeeping
      // surprise — latch it as overflow (fail closed) rather than slicing it
      // away.
      if (tracesInFlight.length) {
        toolEvents = [...tracesInFlight, ...toolEvents];
        tracesInFlight = [];
        if (toolEvents.length > TURN_TOOL_EVENT_QUEUE_MAX) {
          const excess = toolEvents.length - TURN_TOOL_EVENT_QUEUE_MAX;
          toolEvents = toolEvents.slice(0, TURN_TOOL_EVENT_QUEUE_MAX);
          noteToolReceiptOverflow("(requeued)", "requeued tool traces", excess);
        }
      }
      sending = false;
    }
  };

  /**
   * Flush what is left before the completion row lands, so the last span of
   * the reply arrives as a delta rather than as a jump at completion.
   *
   * Bounded on BOTH axes. `TURN_DELTA_DRAIN_BATCHES` caps how many batches it
   * will push, so a long reply cannot make the turn's completion wait on its
   * whole backlog; and the loop stops the moment a beat retires neither text
   * nor traces, so a server that is refusing cannot spin here. Whatever is left
   * is not lost — the terminal `finalText` is the authoritative reply, and the
   * completion carries the traces.
   */
  const drainDeltas = async (): Promise<void> => {
    for (let batch = 0; batch < TURN_DELTA_DRAIN_BATCHES; batch += 1) {
      if (!pending && !inFlight && toolEvents.length === 0) return;
      const before = inFlight;
      const hadText = Boolean(pending || inFlight);
      const tracesBefore = toolEvents.length;
      await flushDelta();
      // No progress — the batch is still in flight under the same sequence, or
      // a beat with only traces left them all queued — means the server is not
      // taking it, and retrying inline would only delay the completion the
      // client is actually waiting for.
      const stuck = hadText ? inFlight !== null && inFlight === before : toolEvents.length >= tracesBefore;
      if (stuck) return;
    }
  };

  // The delta cadence, which is NOT the liveness cadence. The reaper's
  // contract is satisfied by a beat every `cfg.heartbeatIntervalMs` (30s in
  // production), but a reply that arrives in 30s clumps is not streaming — so
  // deltas run on their own short timer and the liveness beat below only fires
  // when the turn has produced nothing to say. Both call the same endpoint, so
  // a delta beat IS a liveness beat; this adds write load only while a turn is
  // actively streaming, and only on this lane.
  const deltaTimer = setInterval(() => {
    // Tracked, not merely fired: the completion path awaits this so a beat
    // holding traces cannot still be in flight when the run stops being
    // `running` and the server's fence starts refusing them.
    beatInFlight = flushDelta();
    void beatInFlight;
  }, Math.min(TURN_DELTA_FLUSH_MS, cfg.heartbeatIntervalMs));
  // The connector-lane reaper writes a claimed run off once its heartbeat goes
  // stale, and a turn's wall clock is far longer than that threshold. Beat on
  // the same interval every other lane does, so a live turn is never reaped and
  // a crashed worker's turn still is. Skipped while a delta beat is in flight
  // or due: that beat already proves the same thing.
  const heartbeat = setInterval(() => {
    if (sending || inFlight || pending || toolEvents.length > 0) return;
    void client
      .heartbeat(runId, { items_collected_so_far: deltaSequence }, undefined, undefined, undefined, turnCredential)
      .then((ack) => {
        if (ack?.continue === false) stopTurn(ack.stop_reason);
        queueSteering(ack?.steer);
      })
      .catch((err) => {
        log.debug('[agent-turn] heartbeat failed:', err);
        stopIfSuperseded(err);
      });
  }, cfg.heartbeatIntervalMs);
  // The heartbeat's answer is the gateway's only way to reach a turn in
  // flight. `continue: false` means the human cancelled: the guest is torn
  // down through the executor's abort hook. Completion after cleanup reports
  // that the owner stopped, allowing the gateway to release the next input.
  // Pending turns the gateway offers as mid-turn inputs, in arrival order,
  // until the guest asks for them (`takeSteering`) and hands them to pi.
  const steering: AgentTurnSteer[] = [];
  const seenInputs = new Set<number>();
  const queueSteering = (batch: HeartbeatResponse['steer']) => {
    for (const message of batch ?? []) {
      if (seenInputs.has(message.run_id) || seenInputs.size >= AGENT_TURN_INPUT_MAX) continue;
      seenInputs.add(message.run_id);
      steering.push({
        runId: message.run_id,
        messageId: message.message_id,
        text: message.text,
        ...(message.ephemeral_context ? { ephemeralContext: message.ephemeral_context } : {}),
      });
    }
  };
  const cancel = new AbortController();
  const stopTurn = (reason: string | undefined) => {
    if (cancel.signal.aborted) return;
    log.info(`[agent-turn] run ${runId} stopping: ${reason ?? 'the gateway said stop'}`);
    cancel.abort();
  };
  // A 409 on a beat means this attempt no longer owns the run: the reaper
  // re-queued it, or another claim holds it. Spending the rest of the turn
  // would only produce output the gateway refuses, so stop like a cancel.
  const stopIfSuperseded = (err: unknown) => {
    if (err instanceof WorkerHttpError && err.status === 409) stopTurn('this attempt no longer owns the run');
  };
  /**
   * Latch receipt-capacity overflow and stop the turn. The queue itself stays
   * bounded (the trace that did not fit is NOT queued); its identity and the
   * running dropped count are retained here so the failure report names the
   * evidence that is missing instead of dropping it silently.
   */
  const noteToolReceiptOverflow = (toolCallId: string, name: string, dropped = 1): void => {
    if (toolReceiptOverflow) toolReceiptOverflow.dropped += dropped;
    else toolReceiptOverflow = { toolCallId, name, dropped };
    stopTurn('tool receipt capacity exceeded');
  };
  /**
   * The honest failure for a turn that outgrew its retained receipt capacity:
   * the retained prefix is the evidence, and the error states that external
   * effects past it are unknown — never a completed turn with a hole in it.
   */
  const toolOverflowError = (): string =>
    `agent turn exceeded its retained tool receipt capacity (${TURN_TOOL_EVENT_QUEUE_MAX} traces): ` +
    `${toolReceiptOverflow?.dropped ?? 0} trace(s) could not be retained, starting with ` +
    `${toolReceiptOverflow?.toolCallId ?? 'unknown'} (${toolReceiptOverflow?.name ?? 'unknown'}); ` +
    `external effects past the retained prefix are unknown`;
  let terminalPayloadStarted = false;
  try {
    const guestCode = await agentGuestBundle();
    // Same executor seam every other lane uses (`resolveJobExecution`): an
    // injected one owns its own limits, otherwise build the isolate here.
    const executor =
      cfg.executor ??
      (await selectExecutor({
        timeoutMs: cfg.timeoutMs,
        // Deny-all but the hosts the gateway named — normally just itself. A
        // connector's open default would let a prompt-injected turn reach the
        // whole internet.
        allowedDomains: turn.allowed_hosts,
        // The turn envelope is one bridge string: session journal, system
        // prompt and base64'd attachments together. The gateway bounds each
        // attachment payload and stored history separately; the connector
        // default is sized for a connector payload, not for that.
        messageBytes: AGENT_TURN_BRIDGE_BYTES,
        memoryMb: AGENT_TURN_ISOLATE_MEMORY_MB,
      }));
    const result = await executor.execute(
      guestCode,
      {
        mode: 'agent_turn',
        turn: {
          provider: {
            api: turn.provider.api,
            provider: turn.provider.provider,
            modelId: turn.provider.model_id,
            ...(turn.provider.compat ? { compat: turn.provider.compat } : {}),
            baseUrl: turn.provider.base_url,
            ...(turn.provider.max_tokens !== undefined ? { maxTokens: turn.provider.max_tokens } : {}),
            ...(turn.provider.reasoning !== undefined ? { reasoning: turn.provider.reasoning } : {}),
            ...(turn.provider.thinking_level_map ? { thinkingLevelMap: turn.provider.thinking_level_map } : {}),
            // pi-ai's own `Model.input`, resolved by the gateway from pi-ai's
            // model registry. Passed through untouched: pi is what enforces it.
            ...(turn.provider.input ? { input: turn.provider.input } : {}),
          },
          systemPrompt: turn.system_prompt,
          ...(turn.effort ? { effort: turn.effort } : {}),
          sessionJsonl: turn.session_jsonl,
          userMessage: turn.message_text,
          ...(turn.ephemeral_context ? { ephemeralContext: turn.ephemeral_context } : {}),
          // Attachment bytes the gateway already resolved out of its artifact
          // store. The guest fetches nothing: an attachment URL never reaches
          // it, so a turn cannot be talked into dialling one.
          ...(turn.message_images && turn.message_images.length > 0
            ? {
                images: turn.message_images.map((image) => ({
                  mimeType: image.mime_type,
                  data: image.data,
                })),
              }
            : {}),
          // Non-image attachments WITH their bytes, which the guest seeds into
          // the turn's `input/` directory. A file
          // whose bytes the gateway could not resolve arrives named but without
          // `data`, and the guest tells the model it cannot open that one. A
          // PDF also gets its text, which is what the file tools can read.
          ...(turn.message_files && turn.message_files.length > 0
            ? {
                files: await withPdfText(
                  turn.message_files.map((file) => ({
                    name: file.name,
                    mimeType: file.mime_type,
                    ...(file.size !== undefined ? { size: file.size } : {}),
                    ...(file.data !== undefined ? { data: file.data } : {}),
                  })),
                  cancel.signal
                ),
              }
            : {}),
          // The agent's enabled skills, seeded as `.skills/<name>/SKILL.md`.
          ...(turn.skills && turn.skills.length > 0
            ? { skills: turn.skills.map((skill) => ({ name: skill.name, content: skill.content })) }
            : {}),
          ...(turn.tools
            ? {
                tools: {
                  gatewayUrl: turn.tools.gateway_url,
                  definitions: turn.tools.definitions.map((tool) => ({
                    mcpId: tool.mcp_id,
                    name: tool.name,
                    description: tool.description,
                    inputSchema: tool.input_schema,
                  })),
                  ...(turn.tools.builtin ? { builtin: turn.tools.builtin } : {}),
        ...(turn.tools.remote_runtime ? { remoteRuntime: { providerId: turn.tools.remote_runtime.provider_id } } : {}),
                  // Names only; the guest selects them out of the plugin
                  // package, which is where their routing and schemas live.
                  // Without the conversation they address there is nothing to
                  // post into, so the names travel with it or not at all —
                  // which is why the conversation is mapped once, below, for
                  // whichever of the two families the turn carries.
                  ...(turn.tools.conversation
                    ? {
                        ...(turn.tools.gateway && turn.tools.gateway.length > 0
                          ? { gateway: turn.tools.gateway as AgentTurnGatewayTool[] }
                          : {}),
                        ...(turn.tools.media && turn.tools.media.length > 0
                          ? { media: turn.tools.media as AgentTurnMediaTool[] }
                          : {}),
                        ...(turn.tools.follow_ups ? { followUps: true as const } : {}),
                        ...((turn.tools.gateway && turn.tools.gateway.length > 0) ||
                        (turn.tools.media && turn.tools.media.length > 0) ||
                        turn.tools.follow_ups
                          ? {
                              conversation: {
                                channelId: turn.tools.conversation.channel_id,
                                conversationId: turn.tools.conversation.conversation_id,
                                platform: turn.tools.conversation.platform,
                              },
                            }
                          : {}),
                      }
                    : {}),
                },
              }
            : {}),
          // The memory hooks reach the same MCP route the tools do, so they
          // need nothing on the wire but which server, which agent, and the
          // recall query when the producer stated one.
          ...(turn.memory
            ? {
                memory: {
                  mcpId: turn.memory.mcp_id,
                  agentId: turn.memory.agent_id,
                  ...(turn.memory.recall_query !== undefined
                    ? { recallQuery: turn.memory.recall_query }
                    : {}),
                },
              }
            : {}),
          // pi's compaction settings and the flush that precedes it: the guest
          // decides and acts, the server records what it reports.
          ...(turn.compaction
            ? {
                compaction: {
                  enabled: turn.compaction.enabled,
                  contextWindow: turn.compaction.context_window,
                  reserveTokens: turn.compaction.reserve_tokens,
                  keepRecentTokens: turn.compaction.keep_recent_tokens,
                },
              }
            : {}),
          ...(turn.memory_flush
            ? {
                memoryFlush: {
                  enabled: turn.memory_flush.enabled,
                  softThresholdTokens: turn.memory_flush.soft_threshold_tokens,
                  systemPrompt: turn.memory_flush.system_prompt,
                  prompt: turn.memory_flush.prompt,
                },
              }
            : {}),
        },
        config: {},
        credentials: job.credentials,
        sessionState: null,
        env,
      },
      {
        signal: cancel.signal,
        takeSteering: () => steering.splice(0),
        // Remote bash for a sandbox-pinned conversation is posted by the host
        // under the turn token, so the guest keeps its deny-all egress.
        ...(runtimeGatewayUrl
          ? {
              onRuntimeExec: async (request: RuntimeExecRequest): Promise<RuntimeExecResult> => {
                const response = await fetch(`${trimTrailingSlashes(runtimeGatewayUrl)}/internal/runtime/exec`, {
                  method: 'POST',
                  headers: { authorization: `Bearer ${job.credentials?.accessToken ?? ''}`, 'content-type': 'application/json' },
                  body: JSON.stringify({
                    command: request.command,
                    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
                  }),
                });
                const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
                return {
                  status: response.status,
                  ...(typeof payload.stdout === 'string' ? { stdout: payload.stdout } : {}),
                  ...(typeof payload.stderr === 'string' ? { stderr: payload.stderr } : {}),
                  ...(typeof payload.exitCode === 'number' ? { exitCode: payload.exitCode } : {}),
                  ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
                  ...(typeof payload.kind === 'string' ? { kind: payload.kind } : {}),
                  ...(typeof payload.retryable === 'boolean' ? { retryable: payload.retryable } : {}),
                  ...(typeof payload.outcome === 'string' ? { outcome: payload.outcome } : {}),
                  ...(payload.sandbox !== undefined ? { sandbox: payload.sandbox } : {}),
                };
              },
            }
          : {}),
        onTurnEvent: (event: AgentTurnEvent) => {
          if (event.type === 'text_delta') {
            // Queued, not accumulated: the next batch carries what the server
            // has not acknowledged, and nothing here is ever discarded. The
            // per-batch cap lives in `flushDelta`.
            pending += event.delta;
            return;
          }
          if (event.type === 'tool_call_start') {
            toolCalls += 1;
            // Remembered until the call ends so the trace carries the arguments
            // the model sent.
            toolArgs.set(event.toolCallId, event.args);
            return;
          }
          if (event.type === 'tool_call_end') {
            // The turn's tool trace, queued onto the same beat the text takes.
            // The server turns it into the established `tool_use` custom event,
            // so the SPA, promptfoo provider and menubar keep one trace shape.
            //
            // Bounded and fail-closed: the queue plus the batch in flight never
            // exceed the cap. A trace that would not fit latches overflow and
            // stops the turn instead of dropping evidence — the retained prefix
            // rides the failure report, and the error names what is missing.
            // Traces already latched as overflow are counted, not queued, so
            // the queue stays bounded after the latch too.
            const input = toolArgs.get(event.toolCallId);
            toolArgs.delete(event.toolCallId);
            if (toolReceiptOverflow) {
              toolReceiptOverflow.dropped += 1;
              return;
            }
            if (toolEvents.length + tracesInFlight.length >= TURN_TOOL_EVENT_QUEUE_MAX) {
              noteToolReceiptOverflow(event.toolCallId, event.name);
              return;
            }
            toolEvents.push({
              tool_call_id: event.toolCallId,
              name: event.name,
              ...(event.inputRunId !== undefined ? { input_run_id: event.inputRunId } : {}),
              ...(input !== undefined ? { input } : {}),
              is_error: event.isError,
              output: event.output,
              ...(event.resultSummary ? { result_summary: event.resultSummary } : {}),
            });
          }
        },
      }
    );
    if (result.mode !== 'agent_turn') {
      return fail(`agent turn produced a ${result.mode} result`);
    }
    // Everything the guest streamed, before the completion row lands. The
    // terminal reply is authoritative and repairs any delta the client missed,
    // so this is not correctness — it is the last span arriving as a delta
    // rather than as a jump at completion. Bounded so a turn cannot hang on a
    // queue the server keeps refusing.
    // The delta timer beats fire-and-forget, so one can still be awaiting the
    // server here. Stop the timer and let that beat settle BEFORE reading the
    // queue: a trace it could not land comes back on its `finally`, and
    // reading first would leave it owned by neither the beat nor the
    // completion. This is the window that made the harness lose whichever of
    // the two traced tools happened to finish nearest the answer.
    clearInterval(deltaTimer);
    clearInterval(heartbeat);
    await beatInFlight;
    await drainDeltas();
    // A turn that outgrew its retained receipt capacity cannot complete: the
    // retained prefix rides a FAILED completion whose error states that
    // external effects past it are unknown. Completing it would deliver an
    // answer with a hole in its evidence.
    if (toolReceiptOverflow) {
      const retained = [...tracesInFlight, ...toolEvents].slice(0, TURN_TOOL_EVENT_QUEUE_MAX);
      tracesInFlight = [];
      toolEvents = [];
      return fail(toolOverflowError(), retained);
    }
    // Whatever drainDeltas could not place rides the completion instead of
    // being dropped. A trace can remain when no text delta triggered a drain
    // or its beat could not deliver. Heartbeat publishing requires the run
    // to remain `running`, which completion ends, so take these before the
    // request rather than relying on a later beat.
    const trailingTraces = [...tracesInFlight, ...toolEvents];
    tracesInFlight = [];
    toolEvents = [];
    // Exact retries share the gateway's completion hash. Once delivery starts,
    // even an exhausted retry budget must not replace this terminal outcome.
    terminalPayloadStarted = true;
    const receipt = await completeAgentTurnOnce(client, {
      run_id: runId,
      worker_id: client.id,
      ...(turnCredential ? { turn_credential: turnCredential } : {}),
      status: 'completed',
      text: result.turn.text,
      ...(trailingTraces.length ? { turn_tool_events: trailingTraces } : {}),
      stop_reason: result.turn.stopReason,
      usage: result.turn.usage,
      session_jsonl: result.turn.sessionJsonl,
      tools_used: result.turn.toolsUsed,
      ...(result.turn.firstError ? { first_error: result.turn.firstError } : {}),
      consumed_inputs: result.turn.consumedInputs.map((input) => ({
        run_id: input.runId, session_entry_id: input.sessionEntryId,
        response_text: input.responseText,
        tools_used: input.toolsUsed,
        ...(input.firstError ? { first_error: input.firstError } : {}),
      })),
      ...(result.turn.repliedInBand ? { replied_in_band: true } : {}),
      ...(result.turn.suggestions ? { suggestions: result.turn.suggestions } : {}),
      exit_reason: 'ok',
    });
    if (receipt.status !== 'completed') {
      return { itemsCollected: 0, error: `agent turn ${receipt.status}`, terminalStatus: receipt.status };
    }
    log.info(
      `[agent-turn] run ${runId} completed after ${deltaSequence} delta batches and ${toolCalls} tool calls`
    );
    return { itemsCollected: 0 };
  } catch (error) {
    if (terminalPayloadStarted) {
      const message = error instanceof Error ? error.message : String(error);
      log.info(`[agent-turn] run ${runId} completion delivery uncertain:`, message);
      return { itemsCollected: 0, error: message };
    }
    // Any failure reports the retained receipt prefix. A provider/runtime
    // error after a tool finished must not erase mandatory external-effect
    // evidence merely because the queue did not overflow.
    const retained = [...tracesInFlight, ...toolEvents].slice(0, TURN_TOOL_EVENT_QUEUE_MAX);
    if (toolReceiptOverflow) return fail(toolOverflowError(), retained);
    return fail(error instanceof Error ? error.message : String(error), retained);
  } finally {
    clearInterval(deltaTimer);
    clearInterval(heartbeat);
  }
}
