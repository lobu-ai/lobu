import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import type {
  NewSessionResponse,
  PromptResponse,
  SessionUpdate,
  ToolCall,
  Usage,
} from '@agentclientprotocol/sdk';
import { AgentErrorCode } from '@lobu/core';
import type { AgentKind } from '@lobu/core/contracts/worker/device-automation';
import { agentProcessPath } from './agent-binaries.js';
import {
  releaseSupervisor,
  spawnSupervisedCli,
  terminateChild,
  waitForTargetExit,
} from './automation-process.js';
import type { ExecutorResult } from './automation.js';

const STDERR_CAP = 1024 * 1024;
const CANCEL_GRACE_MS = 2_000;
const ADAPTER_EXIT_GRACE_MS = 3_000;
const TRANSCRIPT_VALUE_CAP = 64 * 1024;
/**
 * Opts in to the typed turn failures Claude's and Codex's ACP adapters report
 * through the JetBrains AIR extension. Without it they fail a turn in prose,
 * which no pattern list keeps up with: Claude alone words its usage limit per
 * limit type (session, weekly, Opus, Sonnet, …).
 */
const TYPED_TURN_FAILURES = {
  jetbrains: { air: { version: 1, capabilities: ['sessionFailure'] } },
};

/** ACP's spec'd error code for an agent that must sign in to its provider. */
const ACP_AUTH_REQUIRED = -32000;

interface TypedTurnFailure {
  category: string;
  title?: string;
  actions: readonly unknown[];
}

/**
 * The typed failure an opted-in adapter attaches to a failed turn's prompt
 * response. That response still says `end_turn`, so this is what tells the
 * two apart. Only `severity: 'error'` failed the turn: Codex also leaves the
 * `warning` of a retry it recovered from on a turn that completed.
 */
function typedTurnFailure(response: PromptResponse | undefined): TypedTurnFailure | undefined {
  const meta = response?._meta as
    | { jetbrains?: { air?: { sessionFailure?: Record<string, unknown> } } }
    | null
    | undefined;
  const failure = meta?.jetbrains?.air?.sessionFailure;
  if (failure?.severity !== 'error' || typeof failure.category !== 'string') return undefined;
  return {
    category: failure.category,
    ...(typeof failure.title === 'string' && failure.title.trim() ? { title: failure.title } : {}),
    actions: Array.isArray(failure.actions) ? failure.actions : [],
  };
}

/**
 * The provider fault a typed failure names. A configured budget and a full
 * context window are a `limit` too, but only they offer a `new_session`
 * action; a provider's own usage or rate limit never does.
 */
function typedFailureCode(failure: TypedTurnFailure): AgentErrorCode | undefined {
  if (failure.category === 'access') return AgentErrorCode.PROVIDER_AUTH;
  if (failure.category === 'limit' && !failure.actions.includes('new_session')) {
    return AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED;
  }
  return undefined;
}

export type AcpAgentKind = Extract<AgentKind, 'claude-code' | 'codex' | 'opencode'>;

/** Configuration for one installed or packaged ACP agent entrypoint. */
export interface AutomationAcpAdapter {
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  /** Mode applied before each prompt (Codex uses `agent`). */
  defaultMode?: string;
  /** ACP config-option id for effort; providers do not use one common id. */
  effortConfigId?: string;
  /** Preserve OpenCode's existing unattended `--auto` permission semantics. */
  autoApprovePermissions?: boolean;
  /**
   * Tools on the run's own Lobu MCP server that this agent may call when it
   * asks permission per call (Codex). Each is allowed once; anything else stays
   * rejected.
   */
  preapprovedMcpTools?: readonly string[];
  /** Hide ambient global/project configuration while keeping provider auth data. */
  isolateXdgConfig?: boolean;
  /** Provider extension metadata forwarded on both session/new and session/resume. */
  sessionMeta?: Record<string, unknown>;
  /** ACP MCP server name; controls provider-visible tool prefixes. */
  mcpServerName?: string;
}

export type AutomationAcpAdapters = Partial<Record<AcpAgentKind, AutomationAcpAdapter>>;

/** The name an ACP session gives the run's own Lobu MCP server. */
export function acpLobuMcpServerName(adapter: AutomationAcpAdapter): string {
  return adapter.mcpServerName ?? 'lobu-memory';
}

export interface AcpTurnOptions {
  agentKind: AcpAgentKind;
  adapter: AutomationAcpAdapter;
  cwd: string;
  prompt: string;
  mcp: { url: string; bearer: string };
  resumeSessionId?: string;
  mode?: string;
  model?: string;
  effort?: string;
  sessionMeta?: Record<string, unknown>;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  onSessionReady: (sessionId: string) => Promise<void>;
  transcript?: AcpTranscript;
}

export interface AcpTurnResult extends ExecutorResult {
  sessionId: string;
  transcriptJsonl: string;
}

type TranscriptEvent =
  | { kind: 'assistant'; messageId: string; text: string }
  | { kind: 'tool'; tool: ToolCall }
  | {
      kind: 'tool-result';
      toolCallId: string;
      failed: boolean;
      output: unknown;
    };

function cappedJsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return '[unserializable ACP value]';
  }
  if (json.length <= TRANSCRIPT_VALUE_CAP) return value;
  return `${json.slice(0, TRANSCRIPT_VALUE_CAP)}…[truncated]`;
}

function contentText(update: SessionUpdate): string | null {
  if (
    (update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk' ||
      update.sessionUpdate === 'user_message_chunk') &&
    update.content.type === 'text'
  ) {
    return update.content.text;
  }
  return null;
}

/** Builds the existing Lobu session JSONL shape from public ACP updates. */
export class AcpTranscript {
  private sessionId: string | null = null;
  private startedAt: string | null = null;
  private readonly entries: Array<Record<string, unknown>> = [];
  private parentId: string | null = null;
  private sequence = 0;

  constructor(private readonly cwd: string) {}

  setSession(sessionId: string): void {
    if (this.sessionId && this.sessionId !== sessionId) {
      throw new Error(`ACP transcript session changed from ${this.sessionId} to ${sessionId}`);
    }
    this.sessionId = sessionId;
    this.startedAt ??= new Date().toISOString();
  }

  appendTurn(prompt: string, events: TranscriptEvent[], usage?: Usage | null): void {
    this.appendMessage('user', [{ type: 'text', text: prompt }]);
    let lastAssistantIndex = -1;
    for (const event of events) {
      if (event.kind === 'assistant') {
        this.appendMessage('assistant', [{ type: 'text', text: event.text }]);
        lastAssistantIndex = this.entries.length - 1;
        continue;
      }
      if (event.kind === 'tool') {
        this.appendMessage('assistant', [
          {
            type: 'tool_use',
            id: event.tool.toolCallId,
            name: event.tool.name ?? event.tool.title,
            input: cappedJsonValue(event.tool.rawInput ?? {}),
          },
        ]);
        continue;
      }
      this.appendMessage('toolResult', [
        {
          type: 'tool_result',
          tool_use_id: event.toolCallId,
          is_error: event.failed,
          content: [{ type: 'text', text: JSON.stringify(cappedJsonValue(event.output)) }],
        },
      ]);
    }
    if (usage && lastAssistantIndex >= 0) {
      const entry = this.entries[lastAssistantIndex] as {
        message?: { usage?: { inputTokens: number; outputTokens: number } };
      };
      if (entry.message) {
        entry.message.usage = {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        };
      }
    }
  }

  /** True once a session id is bound, i.e. `toJsonl` can serialize. */
  get hasSession(): boolean {
    return this.sessionId != null;
  }

  /**
   * Append-only by construction: the header is frozen at session setup so each
   * finalize round's upload is a byte-exact prefix extension of the previous
   * one. The server's snapshot upsert rejects any divergent continuation.
   */
  toJsonl(): string {
    if (!this.sessionId) throw new Error('cannot serialize an ACP transcript before session setup');
    const session = {
      type: 'session',
      version: 3,
      id: this.sessionId,
      timestamp: this.startedAt,
      cwd: this.cwd,
    };
    return [session, ...this.entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
  }

  private appendMessage(role: string, content: unknown): void {
    const id = `acp-${++this.sequence}`;
    this.entries.push({
      type: 'message',
      id,
      parentId: this.parentId,
      timestamp: new Date().toISOString(),
      message: { role, content },
    });
    this.parentId = id;
  }
}

/**
 * Whether a permission request is for a pre-approved tool on the run's own Lobu
 * MCP server. Codex announces each MCP call as a `tool_call` whose `rawInput`
 * names its `server` and `tool`, then asks approval under the same
 * `toolCallId`. A request that cannot be tied to such a call (a shell command,
 * a file edit, a tool on another MCP server) is not one.
 */
function isPreapprovedMcpCall(
  call: ToolCall | undefined,
  serverName: string,
  preapprovedTools: readonly string[]
): boolean {
  const input = call?.rawInput;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return false;
  const { server, tool } = input as { server?: unknown; tool?: unknown };
  return server === serverName && typeof tool === 'string' && preapprovedTools.includes(tool);
}

function collectStderr(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (size >= STDERR_CAP) return;
      const kept = buffer.subarray(0, STDERR_CAP - size);
      chunks.push(kept);
      size += kept.length;
    });
    const finish = () => resolve(Buffer.concat(chunks).toString('utf8'));
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', finish);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

interface TurnControl {
  reached: Promise<'timeout' | 'cancel'>;
  stop: () => void;
}

/** A deadline that also ends on daemon cancellation; `stop` disarms both. */
function turnControl(timeoutMs: number, abortSignal: AbortSignal | undefined): TurnControl {
  let stop = () => {};
  const reached = new Promise<'timeout' | 'cancel'>((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref?.();
    const onAbort = () => resolve('cancel');
    if (abortSignal?.aborted) onAbort();
    else abortSignal?.addEventListener('abort', onAbort, { once: true });
    stop = () => {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
    };
  });
  return { reached, stop };
}

/** The setup deadline or cancellation fired before the prompt started. */
class AcpTurnInterrupted extends Error {
  constructor(readonly reason: 'timeout' | 'cancel') {
    super(`ACP turn ${reason} before its prompt started`);
  }
}

/** Run one Automation prompt through a provider's stable ACP v1 entrypoint. */
export async function runAcpTurn(
  options: AcpTurnOptions
): Promise<AcpTurnResult> {
  const started = Date.now();
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.adapter.env };
  env.PATH = agentProcessPath(env.PATH);
  delete env.WORKER_API_TOKEN;
  delete env.LOBU_API_TOKEN;
  delete env.LOBU_MEMORY_URL;
  let isolatedConfigDir: string | undefined;
  if (options.adapter.isolateXdgConfig) {
    isolatedConfigDir = mkdtempSync(path.join(tmpdir(), 'lobu-acp-config-'));
    env.XDG_CONFIG_HOME = isolatedConfigDir;
  }

  let supervised: ReturnType<typeof spawnSupervisedCli>;
  try {
    supervised = spawnSupervisedCli(
      options.adapter.command,
      options.adapter.args ?? [],
      env,
      { stdin: 'pipe' }
    );
  } catch (error) {
    if (isolatedConfigDir) rmSync(isolatedConfigDir, { recursive: true, force: true });
    throw error;
  }
  const proc = supervised.supervisor;
  if (!proc.stdin || !proc.stdout || !proc.stderr) {
    await terminateChild(proc);
    if (isolatedConfigDir) rmSync(isolatedConfigDir, { recursive: true, force: true });
    throw new Error(`${options.agentKind} ACP supervisor spawned without bidirectional stdio`);
  }
  const stderrPromise = collectStderr(proc.stderr);
  const transcript = options.transcript ?? new AcpTranscript(options.cwd);
  const events: TranscriptEvent[] = [];
  const tools = new Map<string, ToolCall>();
  let assistantOutput = '';
  let connection: acp.ClientConnection | undefined;
  let sessionId = options.resumeSessionId ?? '';
  let promptResponse: PromptResponse | undefined;
  let timedOut = false;
  let cancelled = false;
  let interruptedBeforePrompt = false;
  let workflowError: unknown;

  // Setup gets its own bound, as long as the prompt's: an adapter that dies or
  // stalls before answering `initialize` would otherwise hold the run past its
  // deadline indefinitely. The prompt keeps its own deadline from its start.
  const setupControl = turnControl(options.timeoutMs, options.abortSignal);
  let promptControl: TurnControl | undefined;
  const beforePrompt = async <T>(request: Promise<T>): Promise<T> => {
    const outcome = await Promise.race([
      request.then((value) => ({ kind: 'value' as const, value })),
      setupControl.reached.then((reason) => ({ kind: 'control' as const, reason })),
      supervised.targetExit.then((target) => ({ kind: 'exit' as const, target })),
    ]);
    if (outcome.kind === 'value') return outcome.value;
    if (outcome.kind === 'control') throw new AcpTurnInterrupted(outcome.reason);
    throw new Error(
      outcome.target.error ?? `${options.agentKind} ACP adapter exited before its session was ready ` +
        `(status=${outcome.target.exitCode}, signal=${outcome.target.signalCode ?? 'none'})`
    );
  };

  const mcpServerName = acpLobuMcpServerName(options.adapter);
  const app = acp
    .client({ name: 'lobu-device-daemon' })
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      // `allow_once`, never `allow_always`, for a pre-approved call: Codex
      // persists "always" into the person's own Codex configuration.
      const selected = options.adapter.autoApprovePermissions
        ? params.options.find((option) => option.kind === 'allow_always') ??
          params.options.find((option) => option.kind === 'allow_once')
        : isPreapprovedMcpCall(
              tools.get(params.toolCall.toolCallId),
              mcpServerName,
              options.adapter.preapprovedMcpTools ?? []
            )
          ? params.options.find((option) => option.kind === 'allow_once')
          : params.options.find((option) => option.kind === 'reject_once') ??
            params.options.find((option) => option.kind === 'reject_always');
      return selected
        ? { outcome: { outcome: 'selected' as const, optionId: selected.optionId } }
        : { outcome: { outcome: 'cancelled' as const } };
    })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      const update = params.update;
      if (update.sessionUpdate === 'agent_message_chunk') {
        const text = contentText(update);
        if (text == null) return;
        assistantOutput += text;
        const messageId = update.messageId ?? `message-${events.length}`;
        const prior = events.at(-1);
        if (prior?.kind === 'assistant' && prior.messageId === messageId) prior.text += text;
        else events.push({ kind: 'assistant', messageId, text });
      } else if (update.sessionUpdate === 'tool_call') {
        const tool = { ...update };
        tools.set(update.toolCallId, tool);
        events.push({ kind: 'tool', tool });
      } else if (update.sessionUpdate === 'tool_call_update') {
        // A call opens before its input has streamed; later updates carry the
        // arguments and a final title, so fold them into the recorded call.
        const tool = tools.get(update.toolCallId);
        if (tool) {
          if (update.name != null) tool.name = update.name;
          if (update.title != null) tool.title = update.title;
          if (update.content != null) tool.content = update.content;
          if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
          if (update.rawOutput !== undefined) tool.rawOutput = update.rawOutput;
        }
        if (update.status !== 'completed' && update.status !== 'failed') return;
        events.push({
          kind: 'tool-result',
          toolCallId: update.toolCallId,
          failed: update.status === 'failed',
          output: update.rawOutput ?? update.content ?? tool?.rawOutput ?? tool?.content ?? null,
        });
      }
      // Deliberately do not persist agent_thought_chunk: ACP exposes public
      // progress and final messages separately from private model reasoning.
    });

  try {
    const stream = acp.ndJsonStream(
      Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>
    );
    connection = app.connect(stream);
    const ctx = connection.agent;
    const initialized = await beforePrompt(ctx.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { session: { configOptions: {} }, _meta: TYPED_TURN_FAILURES },
      clientInfo: { name: 'lobu-device-daemon', version: '1' },
    }));
    if (initialized.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(
        `${options.agentKind} ACP negotiated unsupported protocol ${initialized.protocolVersion}`
      );
    }
    if (initialized.agentCapabilities?.mcpCapabilities?.http !== true) {
      throw new Error(`${options.agentKind} ACP adapter does not support HTTP MCP servers`);
    }

    const sessionMeta = options.sessionMeta ?? options.adapter.sessionMeta;
    const mcpServers = [
      {
        type: 'http' as const,
        name: mcpServerName,
        url: options.mcp.url,
        headers: [{ name: 'Authorization', value: `Bearer ${options.mcp.bearer}` }],
      },
    ];
    if (options.resumeSessionId) {
      if (initialized.agentCapabilities?.sessionCapabilities?.resume == null) {
        throw new Error(`${options.agentKind} ACP adapter does not support session/resume`);
      }
      await beforePrompt(ctx.request(acp.methods.agent.session.resume, {
        sessionId: options.resumeSessionId,
        cwd: options.cwd,
        mcpServers,
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      }));
      sessionId = options.resumeSessionId;
    } else {
      const created = (await beforePrompt(ctx.request(acp.methods.agent.session.new, {
        cwd: options.cwd,
        mcpServers,
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      }))) as NewSessionResponse;
      sessionId = created.sessionId;
    }
    transcript.setSession(sessionId);

    // Persist the exact id before the prompt can mutate the workspace. A failed
    // checkpoint aborts the turn instead of creating an unresumable session.
    await beforePrompt(options.onSessionReady(sessionId));
    if (options.model) {
      await beforePrompt(ctx.request(acp.methods.agent.session.setConfigOption, {
        sessionId,
        configId: 'model',
        value: options.model,
      }));
    }
    const mode = options.mode ?? options.adapter.defaultMode;
    if (mode) {
      await beforePrompt(ctx.request(acp.methods.agent.session.setMode, { sessionId, modeId: mode }));
    }
    if (options.effort && options.adapter.effortConfigId) {
      await beforePrompt(ctx.request(acp.methods.agent.session.setConfigOption, {
        sessionId,
        configId: options.adapter.effortConfigId,
        value: options.effort,
      }));
    }

    setupControl.stop();
    promptControl = turnControl(options.timeoutMs, options.abortSignal);
    const control = promptControl.reached;
    const prompt = ctx.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'text', text: options.prompt }],
    });
    const outcome = await Promise.race([
      prompt.then((response) => ({ kind: 'response' as const, response })),
      control.then((reason) => ({ kind: 'control' as const, reason })),
      supervised.targetExit.then((target) => ({ kind: 'exit' as const, target })),
    ]);
    if (outcome.kind === 'response') {
      promptResponse = outcome.response;
      cancelled = outcome.response.stopReason === 'cancelled';
    } else if (outcome.kind === 'control') {
      timedOut = outcome.reason === 'timeout';
      cancelled = outcome.reason === 'cancel';
      await ctx.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => {});
      const cancelledResponse = await Promise.race([
        prompt.catch(() => undefined),
        delay(CANCEL_GRACE_MS).then(() => undefined),
      ]);
      promptResponse = cancelledResponse;
    } else {
      throw new Error(
        outcome.target.error ?? `${options.agentKind} ACP adapter exited before the prompt completed ` +
          `(status=${outcome.target.exitCode}, signal=${outcome.target.signalCode ?? 'none'})`
      );
    }

    if (initialized.agentCapabilities?.sessionCapabilities?.close != null) {
      await ctx.request(acp.methods.agent.session.close, { sessionId }).catch(() => {});
    }
  } catch (error) {
    if (error instanceof AcpTurnInterrupted) {
      interruptedBeforePrompt = true;
      timedOut = error.reason === 'timeout';
      cancelled = error.reason === 'cancel';
    } else {
      workflowError = error;
    }
  } finally {
    setupControl.stop();
    promptControl?.stop();
    connection?.close();
    proc.stdin.end();
    const graceful = await waitForTargetExit(supervised.targetExit, ADAPTER_EXIT_GRACE_MS);
    if (graceful.target) await releaseSupervisor(proc);
    else await terminateChild(proc);
    if (isolatedConfigDir) rmSync(isolatedConfigDir, { recursive: true, force: true });
  }

  const stderr = await Promise.race([
    stderrPromise,
    delay(1_000).then(() => ''),
  ]);
  const durationMs = Date.now() - started;
  if (workflowError) {
    const detail = workflowError instanceof Error ? workflowError.message : String(workflowError);
    const authRequired =
      workflowError instanceof acp.RequestError && workflowError.code === ACP_AUTH_REQUIRED;
    return {
      output: assistantOutput,
      error: stderr.trim() ? `${detail}: ${stderr.trim().slice(-500)}` : detail,
      ...(authRequired ? { errorCode: AgentErrorCode.PROVIDER_AUTH } : {}),
      exitCode: null,
      exitSignal: null,
      exitReason: 'crash',
      durationMs,
      sessionId,
      // A rejected resume leaves `sessionId` set but no session bound, and
      // serializing then would mask the real failure with a second throw.
      transcriptJsonl: transcript.hasSession ? transcript.toJsonl() : '',
    };
  }
  if (interruptedBeforePrompt) {
    return {
      output: assistantOutput,
      error: timedOut
        ? `${options.agentKind} ACP turn timed out after ${Math.trunc(options.timeoutMs / 1000)}s before its prompt started`
        : null,
      exitCode: null,
      exitSignal: 'SIGTERM',
      exitReason: cancelled ? 'cancelled' : 'timeout',
      durationMs,
      sessionId,
      transcriptJsonl: transcript.hasSession ? transcript.toJsonl() : '',
    };
  }

  transcript.appendTurn(options.prompt, events, promptResponse?.usage);
  const failure = typedTurnFailure(promptResponse);
  const exitReason = cancelled
    ? 'cancelled'
    : timedOut
      ? 'timeout'
      : promptResponse?.stopReason === 'end_turn' && !failure
        ? 'ok'
        : 'error_message';
  const failed = exitReason === 'error_message';
  const error =
    exitReason === 'timeout'
      ? `${options.agentKind} ACP prompt timed out after ${Math.trunc(options.timeoutMs / 1000)}s`
      : !failed
        ? null
        : failure
          ? (failure.title ?? `${options.agentKind} ACP turn failed (${failure.category})`)
          : `${options.agentKind} ACP stopped with reason ${promptResponse?.stopReason ?? 'unknown'}`;
  const errorCode = failed && failure ? typedFailureCode(failure) : undefined;
  return {
    output: assistantOutput,
    error,
    ...(errorCode ? { errorCode } : {}),
    exitCode: exitReason === 'ok' ? 0 : null,
    exitSignal: cancelled || timedOut ? 'SIGTERM' : null,
    exitReason,
    durationMs,
    sessionId,
    transcriptJsonl: transcript.toJsonl(),
  };
}
