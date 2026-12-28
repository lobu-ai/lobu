/**
 * The agent-session GUEST. This module is bundled by `bundle.ts` with the
 * lane's own esbuild options and executed inside the isolate, so it must stay
 * portable: no `node:` import, no host module, nothing the guest prelude does
 * not provide.
 *
 * It runs Pi's original AgentSession with an in-memory SessionManager. The
 * provider call is pi-ai's fetch-native Anthropic or OpenAI path, which
 * reaches the network through the prelude's streaming `fetch` and therefore
 * through the host's one egress module. A tool call is
 * the same kind of request to the same host: the gateway's MCP route, over the
 * same `fetch`, under the same allowlist. A workspace tool never leaves the
 * isolate at all: `bash` is just-bash over an in-memory filesystem that lives
 * for this turn.
 *
 * The turn holds ONE credential and never a real one. `provider.apiKey` is the
 * host's vault placeholder over the gateway's per-turn worker token; the host
 * swaps it into the outbound header, the secret proxy accepts it as the
 * provider credential and the MCP route accepts it as the bearer.
 */

import type { AgentTool, AgentMessage } from '@mariozechner/pi-agent-core';
import { mcpToolResult, toolImageBudget, type ToolImageBudget, type ToolResult } from '@lobu/plugin-toolkit';
import { FOLLOW_UP_SUGGESTIONS_PROMPT, parseFollowUpSuggestions, skillDirectoryName, TURN_INPUT_RUN_HEADER, type SuggestedPrompt } from '@lobu/core/agent-tooling';
import { createGatewayTools } from './gateway-tools.js';
import { createTurnMediaTools } from './media-tools.js';
import { createTurnMemoryHooks, type TurnMemory } from './memory.js';
import { estimatePromptTokenCost, memoryFlushDue, MEMORY_FLUSH_STATE_CUSTOM_TYPE } from '@lobu/core/memory-flush';
import { isRetrievalTool, summarizeToolTrace } from '@lobu/core/tool-trace-summary';
import { askAside, createNativeSession, nativeSessionJsonl, promptNativeSession } from './native-session.js';
import { MAX_TOOL_CALLS_PER_TURN } from './types.js';
import type { AgentTurnEvent, AgentTurnFile, AgentTurnInput, AgentTurnOutput, AgentTurnTool, AgentTurnSteer, RuntimeExecRequest, RuntimeExecResult } from './types.js';
import {
  createWorkspace, INPUT_DIR, SKILLS_DIR,
  type AgentWorkspace, type WorkspaceSeedFile,
} from './workspace.js';

/** Third-party MCP server on the other side of the gateway: generous, never forever. */
const TOOL_CALL_TIMEOUT_MS = 120_000;

/**
 * The follow-up chips request. It runs after the answer has streamed and
 * before the turn completes, so this bounds how much later the reply is
 * marked done; a slower model simply yields no chips.
 */
const FOLLOW_UPS_TIMEOUT_MS = 10_000;
/** A chips reply is a few short JSON objects. */
const FOLLOW_UPS_MAX_TOKENS = 400;

/**
 * What of a tool's output the host sees in the event stream.
 *
 * Mirrors `TURN_TOOL_OUTPUT_MAX_CHARS`, the wire contract's `maxLength` on the
 * same field, rather than importing it: the protocol module pulls TypeBox in,
 * and the guest bundle takes only the pure `@lobu/core` modules. The mirror is
 * held by the tool-output test, which drives a result of exactly this length
 * and one past it through the real schemas — a change to either number on its
 * own turns it red.
 */
const TOOL_EVENT_OUTPUT_CHARS = 2_000;

/** The MCP proxy's REST reply for a tool call. */
interface McpToolReply {
  content?: Array<{ type?: string; text?: string }>;
  error?: string;
  isError?: boolean;
  structuredContent?: unknown;
}

function joinText(content: McpToolReply['content']): string {
  return (content ?? [])
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('\n');
}

/**
 * One tool call: `POST {gateway}/mcp/{mcpId}/tools/{name}` with the turn's
 * credential as bearer. The gateway runs the agent's guardrails and approval
 * policy before the upstream sees the call, and answers a refusal as an error
 * result, so a blocked or approval-gated call reaches the model as text and the
 * turn goes on.
 */
async function callMcpTool(
  gatewayUrl: string,
  credential: string,
  tool: AgentTurnTool,
  args: unknown,
  timeoutMs = TOOL_CALL_TIMEOUT_MS,
  supportsImages = true,
  imageBudget?: ToolImageBudget,
  inputRunId?: number,
  /** Ask for the raw JSON result whatever the tool. */
  rawJson = false
): Promise<ToolResult> {
  const url = `${gatewayUrl}/mcp/${encodeURIComponent(tool.mcpId)}/tools/${encodeURIComponent(tool.name)}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credential}`,
        'Content-Type': 'application/json',
        // A retrieval result is summarised into the tool trace from its
        // structured body; capture validates the save receipt. The gateway
        // renders markdown unless asked.
        ...(rawJson || isRetrievalTool(tool.name) || tool.name === 'save_memory' ? { 'x-mcp-format': 'json' } : {}),
        // The steered input this call answers. The gateway verifies it against
        // the turn's stored inputs before a write keys on its message; absent
        // means the turn's own (owner) input.
        ...(inputRunId !== undefined ? { [TURN_INPUT_RUN_HEADER]: String(inputRunId) } : {}),
      },
      body: JSON.stringify(args ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`MCP tool ${tool.mcpId}/${tool.name} timed out`);
    }
    throw error;
  }
  let reply: McpToolReply;
  try {
    reply = (await response.json()) as McpToolReply;
  } catch (error) {
    throw new Error(
      `${tool.name} returned a non-JSON response (status ${response.status}): ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const text = joinText(reply.content);
  if (!response.ok) {
    throw new Error(reply.error || text || `${tool.name} failed (${response.status})`);
  }
  // Keep the canonical failure flag and receipt through the plugin boundary.
  // Ordinary agent tools render this same result below; no second transport.
  return {
    ...reply,
    ...mcpToolResult(reply.isError === true ? reply.content?.filter(part => part?.type === 'text') : reply.content,
      reply.error || '', supportsImages, imageBudget),
  };
}

/**
 * pi's tool objects for the turn's manifest: the gateway's MCP tools, then its
 * conversation tools, then the workspace's own.
 *
 * `onAskUserPosted` is threaded through because `ask_user` ends the turn — see
 * `createGatewayTools`.
 */
function buildTools(
  input: AgentTurnInput,
  credential: string,
  onAskUserPosted: () => void,
  onInBandReplyDelivered: () => void,
  emit: (event: AgentTurnEvent) => void,
  inputRunFor: (toolCallId: string) => number | undefined,
  runtimeExec?: (request: RuntimeExecRequest) => Promise<RuntimeExecResult>
): { tools: AgentTool[]; workspace: AgentWorkspace | null; canReadFiles: boolean; imageBudget: ToolImageBudget } {
  const imageBudget = toolImageBudget((input.images ?? []).map(image => ({ type: 'image', data: image.data })));
  const tools = input.tools;
  if (!tools) return { tools: [], workspace: null, canReadFiles: false, imageBudget };
  // ONE workspace for the whole turn: the file tools act on it and
  // `upload_file` reads it, so the file the model just wrote is the file it can
  // show. Built even when no file tool was admitted but a media tool was, since
  // `bash` alone is enough to produce something worth uploading.
  // On a sandbox-pinned conversation `bash` runs in the remote runtime through
  // the host; file tools stay on the in-memory workspace.
  const remote = tools.remoteRuntime && runtimeExec ? { exec: runtimeExec } : undefined;
  const workspace: AgentWorkspace | null =
    tools.builtin && tools.builtin.length > 0 ? createWorkspace(tools.builtin, remote) : null;
  const gateway =
    tools.gateway && tools.gateway.length > 0 && tools.conversation
      ? createGatewayTools(tools.gateway, {
          gatewayUrl: tools.gatewayUrl,
          credential,
          conversation: tools.conversation,
          onAskUserPosted,
          onInBandReplyDelivered,
          inputRunFor,
        })
      : [];
  const media =
    tools.media && tools.media.length > 0 && tools.conversation
      ? createTurnMediaTools(tools.media, {
          gatewayUrl: tools.gatewayUrl,
          credential,
          conversation: tools.conversation,
          workspace,
          // The isolate has one channel out — its event stream — so the upload
          // notification rides that and the host decides what to do with it.
          onFileUploaded: (data) => emit({ type: 'file_uploaded', data }),
          inputRunFor,
        })
      : [];
  const mcp: AgentTool[] = tools.definitions.map((tool) => ({
    name: tool.name,
    label: `${tool.mcpId}/${tool.name}`,
    description: tool.description,
    // A plain JSON schema: pi-ai validates arguments against it as-is.
    parameters: tool.inputSchema as never,
    execute: async (toolCallId: string, args: unknown) => {
      const result = await callMcpTool(
        tools.gatewayUrl,
        credential,
        tool,
        args,
        TOOL_CALL_TIMEOUT_MS,
        input.provider.input?.includes('image') === true,
        imageBudget,
        inputRunFor(toolCallId)
      );
      const text = joinText(result.content);
      if (result.isError === true) throw new Error(String(result.error || text || `${tool.name} failed`));
      return {
        content: text || result.content.some((part) => part.type === 'image')
          ? result.content
          : [{ type: 'text' as const, text: `${tool.name} completed.` }],
        details: {},
      };
    },
  }));
  // Remote bash cannot open the isolate's seeded files.
  const bashCanRead = (tools.builtin ?? []).includes('bash') && !tools.remoteRuntime;
  const canReadFiles =
    workspace !== null && ((tools.builtin ?? []).includes('read') || bashCanRead);
  return {
    tools: [...mcp, ...gateway, ...media, ...(workspace?.tools ?? [])],
    workspace,
    canReadFiles,
    imageBudget,
  };
}

/**
 * Where a plugin hook's own diagnostics go.
 *
 * The prelude routes `console` to the host `log` capability, which redacts the
 * line and charges it to the run's log budget — the same channel every other
 * guest line takes. `PluginLogger` takes a message plus optional structured
 * data, so the data rides as a second argument rather than being folded into
 * the message.
 */
const guestLogger = {
  debug: (message: string, data?: Record<string, unknown>) => console.debug(message, data ?? {}),
  info: (message: string, data?: Record<string, unknown>) => console.info(message, data ?? {}),
  warn: (message: string, data?: Record<string, unknown>) => console.warn(message, data ?? {}),
  error: (message: string, data?: Record<string, unknown>) => console.error(message, data ?? {}),
};

/**
 * The plain text of a user message, for keying per-message transient context.
 *
 * Pi normalises `content` to either a string or a block array depending on the
 * path, and rewrites blocks on the way to the provider, so the text is what is
 * stable across both ends.
 */
function messageText(message: unknown): string | undefined {
  // `AgentMessage` includes a branch-summary variant with no `content` at all,
  // so this reads defensively rather than narrowing to one shape.
  //
  // `''` and `undefined` are DIFFERENT answers and both are returned as-is: a
  // file-only turn (an upload with no caption, which the producer admits
  // whenever attachments are present) has empty text, and that empty string is
  // the key its context is stored under. Collapsing it to `undefined` loses the
  // file description — the model's only account of what it was sent.
  if (!message || typeof message !== 'object') return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : ''
    )
    .join('');
}

/**
 * Clip a tool result down to what the trace carries, MARKER INCLUDED.
 *
 * The `…` counts against the cap, so the slice reserves its one character.
 * Appending it to a full-width slice overshoots by one, and the overshoot is
 * not cosmetic: the heartbeat route drops a body that fails the schema, taking
 * the turn's text delta with it, and the completion route answers 400 — which
 * the arm reports as a FAILED turn, discarding an answer the model already
 * produced if the oversized trace rides its completion.
 */
function clip(text: string): string {
  return text.length > TOOL_EVENT_OUTPUT_CHARS ? `${text.slice(0, TOOL_EVENT_OUTPUT_CHARS - 1)}…` : text;
}

/**
 * A file name as a single path segment.
 *
 * The host caps the length and the workspace `resolve` refuses a traversing
 * path, but an attachment name is user-controlled and arrives with whatever
 * separators the uploader had, so a `/` is flattened here rather than being
 * allowed to create surprise subdirectories under `input/`. The isolate uses
 * POSIX paths, where a backslash is an ordinary filename character.
 */
function baseName(name: string): string {
  const segment = name.split('/').filter(Boolean).pop() ?? 'attachment';
  return segment === '.' || segment === '..' ? 'attachment' : segment;
}

/** An attachment that has bytes, and where it and its text go in the workspace. */
interface PlacedFile {
  file: AgentTurnFile & { data: string };
  path: string;
  text?: { path: string; content: string };
}

/**
 * Give every readable attachment its own path. Two uploads may share a name,
 * and an extracted text must not land on a file the user sent.
 */
function placeFiles(files: AgentTurnInput['files']): PlacedFile[] {
  const taken = new Set<string>();
  const claim = (name: string): string => {
    const dot = name.lastIndexOf('.');
    const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let candidate = name;
    for (let copy = 2; taken.has(candidate); copy++) candidate = `${stem} (${copy})${extension}`;
    taken.add(candidate);
    return `${INPUT_DIR}/${candidate}`;
  };
  const placed: PlacedFile[] = (files ?? [])
    .filter((file): file is PlacedFile['file'] => file.data !== undefined)
    .map((file) => ({ file, path: claim(baseName(file.name)) }));
  for (const entry of placed) {
    const content = entry.file.text;
    if (content !== undefined) entry.text = { path: claim(`${baseName(entry.path)}.txt`), content };
  }
  return placed;
}

/**
 * Put the turn's attachments and skills in the filesystem before the model runs.
 *
 * The host already resolved every byte, so seeding is only a write into the
 * in-memory tree at the paths named in the agent prompt.
 */
async function seedWorkspace(workspace: AgentWorkspace, input: AgentTurnInput): Promise<void> {
  const seeds: WorkspaceSeedFile[] = [];
  for (const { file, path, text } of placeFiles(input.files)) {
    seeds.push({ path, data: file.data });
    if (text) seeds.push({ path: text.path, text: text.content });
  }
  for (const skill of input.skills ?? []) {
    const dir = skillDirectoryName(skill.name);
    if (!dir) {
      console.warn(`Skipping skill with invalid name: ${skill.name}`);
      continue;
    }
    seeds.push({ path: `${SKILLS_DIR}/${dir}/SKILL.md`, text: skill.content });
  }
  if (seeds.length === 0) return;
  await workspace.seed(seeds);
}

/**
 * One line per non-image attachment, appended to the user turn.
 *
 * Named even when readable, because the model has to learn the file exists
 * before it can decide to open it. A file the gateway could not resolve is
 * listed as unopenable rather than dropped, so the model never answers about an
 * attachment it was told nothing about.
 */
function describeFiles(files: AgentTurnInput['files'], canRead: boolean): string {
  if (!files || files.length === 0) return '';
  const describe = ({ file, path, text }: PlacedFile) => {
    const notes = [
      ...(text ? [`its extracted text is in ${text.path}`] : []),
      ...(file.textNote ? [file.textNote] : []),
    ];
    return `- ${path} (${file.mimeType}${file.size !== undefined ? `, ${file.size} bytes` : ''})`
      + (notes.length > 0 ? `: ${notes.join('; ')}` : '');
  };
  // A seeded file is only READABLE if this turn actually carries a tool that
  // opens one. Without `read` or `bash`, the bytes are on the filesystem and
  // unreachable, so naming a path would send the model after a tool it was
  // never given — worse than telling it plainly that it cannot open the file.
  const readable = canRead ? placeFiles(files) : [];
  const unopenable = canRead
    ? files.filter((file) => file.data === undefined)
    : files;
  const parts: string[] = [];
  if (readable.length > 0) {
    parts.push(
      `The user attached ${readable.length} non-image file(s), saved in your workspace. `
        + `Read them with your file tools:\n${readable.map(describe).join('\n')}`
    );
  }
  if (unopenable.length > 0) {
    parts.push(
      `The user also attached ${unopenable.length} file(s) whose contents could not be `
        + `retrieved, so this turn cannot open them:\n`
        + `${unopenable.map((file) => `- ${file.name} (${file.mimeType})`).join('\n')}`
    );
  }
  return parts.join('\n\n');
}

/** Where the turn's skills were seeded, so the model knows to read them. */
function describeSkills(skills: AgentTurnInput['skills'], canRead: boolean): string {
  if (!skills || skills.length === 0 || !canRead) return '';
  const named = skills
    .map((skill) => ({ dir: skillDirectoryName(skill.name), name: skill.name }))
    .filter((entry): entry is { dir: string; name: string } => entry.dir !== null);
  if (named.length === 0) return '';
  const listing = named
    .map((entry) => `- ${SKILLS_DIR}/${entry.dir}/SKILL.md (${entry.name})`)
    .join('\n');
  return `You have ${named.length} skill(s) available as files in your workspace. `
    + `Read the relevant one before acting on a task it covers:\n${listing}`;
}

/**
 * Run one turn and resolve with its native Pi session checkpoint.
 *
 * `emit` is the host bridge: every call crosses into the worker while the
 * stream is still open, so deltas arrive while the turn is running.
 */
export async function runAgentTurn(
  input: AgentTurnInput,
  emit: (event: AgentTurnEvent) => void,
  takeSteering: () => AgentTurnSteer[] = () => [],
  runtimeExec?: (request: RuntimeExecRequest) => Promise<RuntimeExecResult>
): Promise<AgentTurnOutput> {
  const credential = input.provider.apiKey;
  if (!credential) throw new Error('the agent turn reached the guest with no credential');

  // Long-term memory, if this turn has any. `@lobu/plugin-memory`'s own hooks,
  // dispatched through the real `PluginHost`, over the MCP route this turn
  // already calls.
  const memory: TurnMemory | null =
    input.memory && input.tools
      ? createTurnMemoryHooks({
          gatewayUrl: input.tools.gatewayUrl,
          credential,
          agentId: input.memory.agentId,
          conversationId: input.tools.conversation?.conversationId ?? '',
          mcpId: input.memory.mcpId,
          callTool: (mcpId, toolName, args, options) =>
            callMcpTool(
              (input.tools as { gatewayUrl: string }).gatewayUrl,
              credential,
              { mcpId, name: toolName, description: '', inputSchema: {} },
              args,
              options?.timeoutMs,
              undefined,
              undefined,
              undefined,
              // The hooks parse every result. The gateway's REST route returns
              // only `content`, so a tool that renders markdown by default
              // (read_knowledge) must be asked for JSON.
              true
            ).then((result) => ({ ...result, content: [{ type: 'text' as const, text: joinText(result.content) }] })),
          logger: guestLogger,
        })
      : null;

  let toolCalls = 0;
  /** Insertion-ordered, so the ledger reads in first-call order. */
  const toolsUsed = new Set<string>();
  /**
   * Per-input attribution for the tools above. The owner input's own calls
   * stay in `toolsUsed`; each steered input run id owns its own ledger. A
   * terminal reply is stamped with its input's ledger only, never the
   * execution-wide union — otherwise a sibling input's calls would be reported
   * as this reply's evidence (#3662).
   */
  const steeredToolsUsed = new Map<number, Set<string>>();
  /**
   * First tool error per input, quoted exactly as the tool returned it. Bound
   * at call START to the input the call was made for, so a result that lands
   * after a mid-turn follow-up stays with its initiating message.
   */
  let ownerFirstError: string | undefined;
  const steeredFirstErrors = new Map<number, string>();
  /** Accepted input run id the active tool call was started for (`undefined` = owner). */
  let activeInputRunId: number | undefined;
  /**
   * The input that emitted the current tool batch: captured on every assistant
   * `message_end` (the message that carries the calls), because a steered
   * follow-up can be appended — moving `activeInputRunId` — between the model
   * emitting a call and the worker starting or finishing it. The result stays
   * with the message that initiated it, never with whichever input is active
   * when it lands.
   */
  let emitInputRunId: number | undefined;
  const toolInputRun = new Map<string, number | undefined>();
  const toolsFor = (runId: number | undefined): Set<string> => {
    if (runId === undefined) return toolsUsed;
    let set = steeredToolsUsed.get(runId);
    if (!set) { set = new Set<string>(); steeredToolsUsed.set(runId, set); }
    return set;
  };
  const noteToolError = (runId: number | undefined, output: string): void => {
    if (!output) return;
    if (runId === undefined) { ownerFirstError ??= output; return; }
    if (!steeredFirstErrors.has(runId)) steeredFirstErrors.set(runId, output);
  };

  // `ask_user` hands the conversation back to the human: the question is posted
  // as buttons and the click returns as a NEW inbound message, which is a new
  // turn. Stop the session at that point, or the model keeps calling tools
  // and answering a question nobody has read yet.
  let askedUser = false;
  /** The guard stopped this turn deliberately; the abort is not a failure. */
  let guardStopped = false;
  // `send_message`/`present_event` posted into the conversation this turn is
  // already answering, so the user has READ the answer and the terminal reply
  // would be the same message twice. Report that signal so the
  // completion route can stamp the flag the renderers already act on.
  let repliedInBand = false;
  // The turn's OWN transient block — the context for `input.userMessage`.
  // Suppressed (set undefined) around the pre-compaction memory flush, which
  // is a side prompt that must not carry it.
  let transientContext: string | undefined;
  /**
   * Transient context per MESSAGE, keyed by the message's own text — the turn
   * opener included.
   *
   * Every message owns its block and no message inherits another's. A steered
   * follow-up brings its own (the API's live attention digest, an automation's
   * instructions), and one that brings none must be answered with none: the
   * context extension prepends to whichever user message is NEWEST, so a
   * per-turn fallback would re-attach the opener's block to every later
   * message — stale digest, wrong instructions, and a prompt-cache prefix that
   * changes on each call.
   *
   * Keyed by TEXT, not object identity: pi rewrites messages on the way to the
   * provider (it stamps `cache_control`, among other things), so the object the
   * context extension sees is not the one `agent.steer` was handed. Text is the
   * stable key available at both ends — `steeredMessages` can use identity
   * because it reads the persisted session branch, where the reference does
   * survive.
   */
  const messageContext = new Map<string, string>();
  const built = buildTools(
    input,
    credential,
    () => { askedUser = true; },
    () => { repliedInBand = true; },
    emit,
    // Bound at `tool_execution_start`, which Pi emits before `execute`.
    (toolCallId) => toolInputRun.get(toolCallId),
    runtimeExec
  );
  const tools = built.tools;
  const session = createNativeSession(input, tools, (message) => {
    // The context of THIS message, or nothing. No per-turn fallback: the
    // extension prepends to the newest user message, so falling back would
    // hand a context-less follow-up the opener's block.
    // `undefined` means the message has no text field to key on at all (a
    // branch summary); `''` is a real key, held by a file-only turn.
    const text = messageText(message);
    return text === undefined ? undefined : messageContext.get(text);
  });
  // Only the isolate must fit the full checkpoint through a bounded bridge.
  // buildTools charged this prompt's images; add the already-hydrated history.
  built.imageBudget.bytes += toolImageBudget(session.sessionManager.getEntries().flatMap<unknown>(entry =>
    entry.type === 'message' && 'content' in entry.message && Array.isArray(entry.message.content)
      ? entry.message.content : []
  )).bytes;
  session.subscribe((event) => {
    if (event.type === 'compaction_end' && event.errorMessage) console.warn(event.errorMessage);
  });
  const agent = session.agent;
  const nativeBeforeToolCall = agent.beforeToolCall;
  // Blocking a tool is not stopping a turn: Pi returns `{block:true}` to the
  // model as a tool ERROR and asks it again, so a spent budget produced
  // another request every time and an answer could still follow `ask_user`.
  //
  // `block` keeps its job — a sibling scheduled in the same batch must not
  // RUN, since `send_message` posts to the user — and
  // `agent.abort()` is what ends generation. Pi's own `terminate` hint cannot
  // do it here: `shouldTerminateToolBatch` needs every result in the batch to
  // set it, and a blocked call is short-circuited as `kind:'immediate'`, which
  // skips `afterToolCall` and so can never carry the flag. `shouldStopAfterTurn`
  // would be the clean seam, but `Agent` never wires it into the loop config.
  agent.beforeToolCall = async (context) => {
    if (askedUser) {
      guardStopped = true;
      agent.abort();
      return {
        block: true,
        reason: 'You have already asked the user a question; this turn is over. Stop and wait for their reply.',
      };
    }
    toolCalls += 1;
    if (toolCalls <= MAX_TOOL_CALLS_PER_TURN) return nativeBeforeToolCall?.(context);
    guardStopped = true;
    agent.abort();
    return {
      block: true,
      reason: `This turn's tool-call budget (${MAX_TOOL_CALLS_PER_TURN}) is spent; answer with what you have.`,
    };
  };

  try {
    // Seed BEFORE the model runs, so the first thing it can do is read an
    // attachment. Awaited rather than fired: a turn that starts before its
    // files exist would report them missing.
    if (built.workspace && built.canReadFiles) await seedWorkspace(built.workspace, input);
    // The producer's query when it stated one (an empty one skips recall),
    // else what the person said.
    const recalled = memory
      ? await memory.recall(input.memory?.recallQuery ?? input.userMessage, agent.state.messages)
      : '';
    transientContext = [
      recalled,
      input.ephemeralContext?.trim()
        ? `Context for this message:\n${input.ephemeralContext.trim()}`
        : '',
      describeFiles(input.files, built.canReadFiles),
      describeSkills(input.skills, built.canReadFiles),
    ]
      .filter(Boolean)
      .join('\n\n');
    // The opener owns its block the same way a steered message does, so the
    // lookup needs no fallback and no later message can inherit it.
    if (transientContext) messageContext.set(input.userMessage, transientContext);

    // The STREAM, not the answer: every delta of every assistant message this
    // turn, in order. It drives the live typing indicator and is the fallback
    // answer for a turn that never settles a message.
    let text = '';
    // Owner-only fallback stream. The aggregate `text` includes steered
    // replies too, so it cannot safely stand in for an unsettled owner answer.
    let ownerText = '';
    let stopReason: string | null = null;
    // Whether the newest assistant message hit the output limit with no text.
    let cutOffEmpty = false;
    let usage: AgentTurnOutput['usage'] = null;
    // While the pre-compaction memory flush runs, nothing it produces is the
    // turn's answer: no deltas leave the isolate and no text is kept.
    let flushing = false;

    // pi drains its steering queue between model calls. Ask the host for what
    // arrived at exactly those points — after an assistant message, after a tool
    // result — and queue it as the user message it is.
    const steeredMessages = new Map<AgentMessage, number>();
    // Steered input run ids in arrival order. A user `message_end` closes the
    // answer to the message before it: the first one closes the owner's, each
    // later one hands the active input to the next steered run. FIFO, not
    // identity: pi rewrites messages on the way to the provider, so the event
    // object is not reliably the one `agent.steer` was handed (see the
    // `messageContext` note above).
    const steeredRunOrder: number[] = [];
    // The turn's answer(s), one per user message the model replied to. Tracked
    // from events rather than read back out of `agent.state.messages` at the
    // end: compaction replaces that array mid-turn, and the newest message is
    // the wrong one to read anyway — see the `text` field of the result.
    let ownerAnswer: string | null = null;
    const inputAnswers = new Map<number, string>();
    let sawInitialUser = false;
    let answer: string | null = null;
    const settleAnswer = () => {
      if (!answer) return;
      if (activeInputRunId === undefined) ownerAnswer = answer;
      else inputAnswers.set(activeInputRunId, answer);
    };
    const steer = () => {
      if (flushing) return;
      for (const message of takeSteering()) {
        const nativeMessage: AgentMessage = {
          role: 'user', content: [{ type: 'text', text: message.text }], timestamp: Date.now(),
        };
        steeredMessages.set(nativeMessage, message.runId);
        steeredRunOrder.push(message.runId);
        // Its own block, beside its own message. Recorded BEFORE the steer so
        // the loader can never see the message without its context.
        // Last writer wins on identical text. Two follow-ups with the SAME
        // words are one key, and the newer message is the one the model is
        // about to answer, so its context is the right answer for that key.
        // The alternative — keeping the first — would show the model stale
        // context beside the message it is answering now.
        const context = message.ephemeralContext?.trim();
        if (context) {
          messageContext.set(message.text, `Context for this message:\n${context}`);
        } else {
          // A follow-up carrying NO context must not inherit an earlier
          // identical message's block.
          messageContext.delete(message.text);
        }
        agent.steer(nativeMessage);
      }
    };

    agent.subscribe((event) => {
      if (event.type === 'tool_execution_end' || (event.type === 'message_end' && (event.message as { role?: string }).role === 'assistant')) {
        steer();
      }
      if (flushing) return;
      if (event.type === 'message_update') {
        const partial = event.assistantMessageEvent as { type?: string; delta?: string };
        if (partial.type === 'text_delta' && typeof partial.delta === 'string') {
          text += partial.delta;
          if (activeInputRunId === undefined) ownerText += partial.delta;
          emit({ type: 'text_delta', delta: partial.delta });
        } else if (partial.type === 'thinking_delta' && typeof partial.delta === 'string') {
          emit({ type: 'thinking_delta', delta: partial.delta });
        }
        return;
      }
      if (event.type === 'message_end') {
        const message = event.message as unknown as {
          role?: string;
          content?: unknown;
          stopReason?: string;
          errorMessage?: string;
          usage?: { input?: number; output?: number };
        };
        // A user message — the prompt, or a steered follow-up Pi injected —
        // closes the answer to the message before it.
        if (message.role === 'user') {
          settleAnswer();
          if (sawInitialUser) activeInputRunId = steeredRunOrder.shift();
          else sawInitialUser = true;
          answer = null;
          return;
        }
        // Tool results end a message too; only the assistant's own carry the
        // turn's outcome.
        if (message.role !== 'assistant') return;
        // The calls this message emitted belong to the input it is answering,
        // whatever steers the turn before they run. Captured here rather than
        // at call start: `steer()` above may already have queued a follow-up
        // whose user message lands before the first call starts.
        emitInputRunId = activeInputRunId;
        // The LAST assistant message with text answers its user message: a
        // narration before a tool call is superseded by the message that
        // follows the result. An EMPTY one (an aborted or errored request)
        // supersedes nothing — the answer already settled stands.
        const settled = assistantText(message.content);
        if (settled.trim()) answer = settled;
        if (typeof message.stopReason === 'string') stopReason = message.stopReason;
        cutOffEmpty = message.stopReason === 'length' && !settled.trim();
        if (message.usage) {
          usage = {
            input: (usage?.input ?? 0) + (message.usage.input ?? 0),
            output: (usage?.output ?? 0) + (message.usage.output ?? 0),
          };
        }
        emit({ type: 'message_end' });
        return;
      }
      if (event.type === 'tool_execution_start') {
        // Bound now, read at END: a call emitted for one input may start and
        // finish after a follow-up steered the turn elsewhere, and the result
        // belongs to the message that initiated it. The binding is the input
        // of the assistant message that emitted the call, not the live input.
        // `undefined` is a real owner binding, not a missing value. Preserve
        // it so a later steer cannot claim an owner tool that starts late.
        toolInputRun.set(event.toolCallId, emitInputRunId);
        emit({ type: 'tool_call_start', toolCallId: event.toolCallId, name: event.toolName, args: event.args });
        return;
      }
      if (event.type === 'tool_execution_end') {
        // Recorded on END, not start, and without filtering `isError` —
        // matching what the retired lane stamped (`recordToolUsed`, from its
        // own `tool_use` event). A failed call still counts as attempted; the
        // guardrail asks whether the tool was reached, not whether it worked.
        const inputRunId = toolInputRun.has(event.toolCallId)
          ? toolInputRun.get(event.toolCallId)
          : activeInputRunId;
        toolInputRun.delete(event.toolCallId);
        toolsFor(inputRunId).add(event.toolName);
        const result = event.result as { content?: Array<{ type?: string; text?: string }> };
        // Summarised BEFORE the clip, from the result as the tool returned it:
        // a retrieval body over the display cap would otherwise parse to
        // nothing and the turn would carry no evidence for its own answer.
        const resultSummary = event.isError ? null : summarizeToolTrace(event.toolName, event.result);
        const output = clip(joinText(result?.content));
        // The first failure of each input, verbatim: the durable record of
        // what actually went wrong, independent of how the model paraphrases
        // it in prose.
        if (event.isError) noteToolError(inputRunId, output);
        emit({
          type: 'tool_call_end',
          toolCallId: event.toolCallId,
          name: event.toolName,
          isError: event.isError,
          output,
          ...(inputRunId !== undefined ? { inputRunId } : {}),
          ...(resultSummary ? { resultSummary } : {}),
        });
      }
    });

    if (!input.userMessage.trim() && !input.images?.length && !input.files?.length) {
      throw new Error('the agent turn reached the guest with neither text nor a readable attachment');
    }

    const flush = input.memoryFlush;
    const compaction = input.compaction;
    const flushState = memoryFlushDue(session.sessionManager.getBranch());
    if (flush?.enabled && flushState.due && compaction?.enabled && memory) {
      const projected = (session.getContextUsage()?.tokens ?? 0) +
        estimatePromptTokenCost([transientContext, input.userMessage].filter(Boolean).join('\n\n'), input.images?.length ?? 0);
      const threshold = compaction.contextWindow - compaction.reserveTokens - flush.softThresholdTokens;
      if (projected >= threshold) {
        flushing = true;
        // The flush is a SIDE prompt: it must not carry the turn's block. The
        // map entry is what the lookup reads, so clearing the variable alone
        // would leave the flush prompt receiving it.
        const mainContext = transientContext;
        transientContext = undefined;
        messageContext.delete(input.userMessage);
        session.setAutoCompactionEnabled(false);
        try {
          await promptNativeSession(session, `${flush.systemPrompt}\n\n${flush.prompt}`);
          if (agent.state.errorMessage) throw new Error(agent.state.errorMessage);
          const reply = latestAssistantText(agent.state.messages);
          session.sessionManager.appendCustomEntry(MEMORY_FLUSH_STATE_CUSTOM_TYPE, {
            compactionCount: flushState.compactionCount,
            outcome: reply !== null && /^\W*NO_REPLY\W*$/i.test(reply.trim()) ? 'no_reply' : 'stored',
            timestamp: Date.now(),
          });
        } catch (error) {
          console.warn('pre-compaction memory flush failed; continuing with the turn', {
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          session.setAutoCompactionEnabled(compaction.enabled);
          transientContext = mainContext;
          if (mainContext) messageContext.set(input.userMessage, mainContext);
          flushing = false;
        }
      }
    }

    await promptNativeSession(session, input.userMessage, input.images);
    // A recovered native retry may have emitted an earlier error. Only the
    // final Agent state decides whether this run failed.
    //
    // Our own guard abort is the exception. Pi records EVERY abort as a run
    // failure (`handleRunFailure` pushes a message and sets `errorMessage`),
    // but a spent budget or an asked question is a deliberate stop, and the
    // text streamed before it is a real answer worth delivering — throwing
    // here would turn it into a failed turn with nothing shown.
    settleAnswer();
    const finalText = ownerAnswer ?? ownerText;
    // Tool-only turns can already have delivered their reply. Reject only a
    // provider-only turn with nothing to show, after native recovery settles.
    // A final message cut off before any text is a failed reply even after a
    // tool, unless the reply already went out in-band.
    const ended = (guardStopped ? null : agent.state.errorMessage) ||
      (cutOffEmpty && !guardStopped && !repliedInBand
        ? 'The model reached its output limit before writing a reply. Any actions it already took still stand.' : null) ||
      (!finalText.trim() && toolsUsed.size === 0 && steeredToolsUsed.size === 0
        ? 'The model returned no response. Please try again.' : null);

    // Capture BEFORE returning, and await it. `agentEnd` itself only starts the
    // write; this isolate is disposed the moment this function resolves, so an
    // unawaited capture would be cancelled every time
    // and memory would silently stop accumulating for every agent on this lane.
    // A failed turn still fires the hook — with its error, which is how the
    // plugin knows not to save a broken exchange.
    // A producer-supplied recall query identifies an Automation dispatch.
    // Its user-role message contains generated instructions and source data.
    if (memory && input.memory?.recallQuery === undefined) {
      // Compaction may remove the current user from model context. The native
      // branch still owns the completed exchange the memory hook must capture.
      const messages = session.sessionManager.getBranch().flatMap((entry) => entry.type === 'message' ? [entry.message] : []);
      await memory.capture(messages, ended ?? undefined);
    }

    if (ended) throw new Error(ended);

    // Follow-up chips, asked of the model that just answered. They ride the
    // result, so the gateway delivers them with the reply: embedded on web's
    // `complete`, posted after the reply on chat, and dropped if a guardrail
    // blocks it. Skipped when the turn already handed control back
    // (`ask_user`), posted its answer in-band, or answered steered follow-ups
    // as well — each of those inputs completes on its own.
    let suggestions: SuggestedPrompt[] = [];
    if (input.tools?.followUps && !askedUser && !repliedInBand && steeredMessages.size === 0 && finalText.trim()) {
      try {
        const reply = await askAside(session, credential, FOLLOW_UP_SUGGESTIONS_PROMPT, {
          maxTokens: FOLLOW_UPS_MAX_TOKENS,
          signal: AbortSignal.timeout(FOLLOW_UPS_TIMEOUT_MS),
        });
        suggestions = parseFollowUpSuggestions(reply);
      } catch (error) {
        // Chips are optional: a slow or failed request leaves the answer as is.
        console.warn('follow-up suggestions failed; the turn completes without them', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      // The answer is the last assistant message WITH TEXT after each user
      // message, not the accumulated stream: a model that narrates before a
      // tool call ("Let me check...") would otherwise deliver that narration
      // glued to its answer, and deltas replayed by a retry or compaction
      // would appear twice. The retired lane shipped the summing version and
      // had to fix it the same way (`finalText` authoritative, PR #1087) —
      // this is the text a possibly-different replica delivers to the user
      // and writes to history, so a garbled value corrupts the durable
      // record, not just one render.
      //
      // One answer PER user message, because a steered follow-up makes Pi
      // answer twice in one turn and the host delivers this field once: taking
      // only the newest message dropped the first answer from Slack (which
      // posts at completion) and from history. And the newest message is
      // ignored when it is EMPTY — a guard abort or a failed request ends the
      // turn on one — so the answer that did settle is still delivered.
      //
      // Falls back to the stream when no assistant message settled: a turn
      // aborted mid-answer still owes the user what it managed to say. The
      // fallback is the owner's only: a steered input without its own settled
      // answer fails below rather than borrowing a sibling's text.
      text: finalText,
      stopReason,
      usage,
      sessionJsonl: nativeSessionJsonl(session),
      toolsUsed: [...toolsUsed],
      ...(ownerFirstError ? { firstError: ownerFirstError } : {}),
      // Pi emits message events before persistence. Receipt identity comes from
      // the finished native branch after retries/compaction have drained.
      consumedInputs: session.sessionManager.getBranch().flatMap((entry) => {
        const runId = entry.type === 'message' ? steeredMessages.get(entry.message) : undefined;
        if (runId === undefined) return [];
        // Fail closed: a steered input the turn never answered must not be
        // completed with another input's text. The server turns this throw
        // into a failed turn, which the reaper then terminalizes honestly.
        const responseText = inputAnswers.get(runId);
        if (!responseText?.trim()) throw new Error(`steered input ${runId} completed without its own answer`);
        return [{
          runId,
          sessionEntryId: entry.id,
          responseText,
          toolsUsed: [...(steeredToolsUsed.get(runId) ?? [])],
          ...(steeredFirstErrors.get(runId) ? { firstError: steeredFirstErrors.get(runId)! } : {}),
        }];
      }),
      ...(repliedInBand ? { repliedInBand: true } : {}),
      ...(suggestions.length > 0 ? { suggestions } : {}),
    };
  } finally {
    session.dispose();
  }
}

/** The text blocks of one assistant message, joined. */
function assistantText(content: unknown): string {
  const blocks = Array.isArray(content) ? (content as Array<{ type?: string; text?: string }>) : [];
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

/** The text of the newest assistant message, or null when there is none. */
function latestAssistantText(messages: readonly AgentMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== 'assistant') continue;
    return assistantText(message.content);
  }
  return null;
}
