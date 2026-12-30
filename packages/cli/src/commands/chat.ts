import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import chalk from "chalk";
import { LOBU_CONFIG_DIR } from "../internal/context.js";
import {
  agentApiBase,
  apiUrlToGatewayOrigin,
  getActiveOrg,
  getAgentApiToken,
  getCurrentContextName,
  resolveContext,
  resolveGatewayUrl,
} from "../internal/index.js";
import { renderMarkdown } from "../utils/markdown.js";
import { loadProjectConfig } from "./_lib/apply/desired-state.js";
/**
 * How `lobu chat --user <platform>:<id>` addresses a recipient: the request
 * body gets `{ [platform]: { [key]: id } }` (plus `thread` when supported).
 * Only platforms with direct-send support appear here.
 */
const CHAT_TARGETS: Record<
  string,
  { key: string; includeThread?: boolean } | undefined
> = {
  telegram: { key: "chatId" },
  slack: { key: "channel", includeThread: true },
  discord: { key: "channelId" },
};

const THREADS_FILE = join(LOBU_CONFIG_DIR, "threads.json");

/** The server scopes a conversation by organization, so a saved thread is too. */
function apiThreadKey(
  context: string,
  org: string | undefined,
  agent: string
): string {
  return JSON.stringify([context, org ?? null, agent]);
}

async function getLastThread(
  context: string,
  org: string | undefined,
  agent: string
): Promise<string | undefined> {
  try {
    const raw = await readFile(THREADS_FILE, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, string>;
    return parsed[apiThreadKey(context, org, agent)];
  } catch {
    return undefined;
  }
}

/** Remember the thread just used; `undefined` is the agent's default conversation. */
async function setLastThread(
  context: string,
  org: string | undefined,
  agent: string,
  threadId: string | undefined
): Promise<void> {
  let store: Record<string, string> = {};
  try {
    const raw = await readFile(THREADS_FILE, "utf-8");
    store = JSON.parse(raw) as Record<string, string>;
  } catch {
    // first-write or corrupt; reset
  }
  const key = apiThreadKey(context, org, agent);
  if (store[key] === threadId) return;
  if (threadId) store[key] = threadId;
  else delete store[key];
  await mkdir(LOBU_CONFIG_DIR, { recursive: true });
  await writeFile(THREADS_FILE, JSON.stringify(store, null, 2), {
    mode: 0o600,
  });
}

interface ChatOptions {
  agent?: string;
  gateway?: string;
  user?: string;
  thread?: string;
  dryRun?: boolean;
  new?: boolean;
  continue?: boolean;
  context?: string;
  org?: string;
  json?: boolean;
}

/**
 * Resolve which org the chat invocation targets. Precedence mirrors the other
 * org-scoped commands (`lobu memory run`, `lobu call`): explicit `--org` >
 * `LOBU_ORG` env > the context's stored `activeOrg`. `getActiveOrg` already
 * folds in the env var and context lookup, so an explicit flag is the only
 * thing layered on top.
 *
 * Returns `undefined` when nothing is configured — the server then falls back
 * to the PAT-bound org / the user's default membership, preserving the
 * pre-flag semantics for callers that never pass `--org`.
 */
async function resolveChatOrg(
  options: Pick<ChatOptions, "org" | "context">
): Promise<string | undefined> {
  if (options.org?.trim()) return options.org.trim();
  return getActiveOrg(options.context);
}

/**
 * Build the Authorization header plus an optional `x-lobu-org` override the
 * embedded gateway honors per-request (membership-checked server-side). The
 * header is omitted entirely when no org is resolved, so unflagged invocations
 * are byte-for-byte identical to the previous semantics.
 */
function agentApiHeaders(
  authToken: string,
  org: string | undefined,
  extra?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${authToken}`,
    ...extra,
  };
  if (org) headers["x-lobu-org"] = org;
  return headers;
}

/**
 * `lobu chat <prompt>` — send a prompt to an agent and stream the response.
 *
 * With --user platform:id, routes through Telegram/Slack.
 * With --continue, resumes the last API thread for (context, org, agent).
 */
export async function chatCommand(
  cwd: string,
  prompt: string,
  options: ChatOptions
): Promise<void> {
  const platformUser = options.user ? parsePlatformUser(options.user) : null;
  const usageError =
    options.user !== undefined && !platformUser
      ? "--user must be <platform>:<id>, for example telegram:12345."
      : platformUser && (options.dryRun || options.new)
        ? `${options.dryRun ? "--dry-run" : "--new"} does not work with --user. Nothing was sent.`
        : undefined;
  if (usageError) {
    console.error(chalk.red(`\n  ${usageError}\n`));
    process.exit(1);
  }

  let gatewayUrl: string;
  if (options.gateway) {
    gatewayUrl = options.gateway;
  } else {
    // Prefer an explicit `--context` over the active context, but fall back
    // to the active context before defaulting to a local `lobu run`. Without
    // this, `lobu chat` against a remote-context-set CLI silently sent every
    // request to localhost:8787 — failing with `fetch failed` if no local
    // gateway was running, or worse, hitting the wrong instance.
    const ctx = await resolveContext(options.context).catch(() => null);
    gatewayUrl = ctx
      ? apiUrlToGatewayOrigin(ctx.url)
      : await resolveGatewayUrl({ cwd });
  }
  // The Agent API lives under `<origin>/lobu` on every Lobu deployment; the
  // context apiUrl and `.env` PORT only give the origin.
  gatewayUrl = agentApiBase(gatewayUrl);

  const authToken = await getAgentApiToken(options.context);
  if (!authToken) {
    console.error(
      chalk.red("\n  Session expired or not logged in. Run `lobu login`.\n")
    );
    process.exit(1);
  }

  const agentId = options.agent ?? (await resolveAgentId(cwd));
  const contextName = options.context ?? (await getCurrentContextName());
  // Explicit `--org` overrides the context's activeOrg for this invocation
  // only (no config write). Threaded as `x-lobu-org` on every Agent API call.
  const org = await resolveChatOrg(options);

  if (platformUser) {
    await sendViaPlatform(gatewayUrl, authToken, {
      agentId,
      platform: platformUser.platform,
      userId: platformUser.userId,
      message: prompt,
      thread: options.thread,
      json: options.json,
      org,
    });
  } else {
    // Saved API threads must never be used as platform routing destinations.
    // Resolve thread: explicit --thread > --continue for this org and agent.
    let threadId = options.thread;
    if (!threadId && options.continue && agentId) {
      threadId = await getLastThread(contextName, org, agentId);
      if (!threadId) {
        console.error(
          chalk.dim(
            `\n  No saved thread for ${agentId} in context ${contextName}; using its default conversation.\n`
          )
        );
      }
    }

    // `forceNew` replaces the session but not its history, which is keyed by
    // conversation. Only an unused thread starts without earlier messages.
    const forceNew = options.new && !threadId;
    await sendViaApi(gatewayUrl, authToken, {
      agentId,
      message: prompt,
      thread: forceNew ? randomUUID() : threadId,
      dryRun: options.dryRun,
      forceNew,
      json: options.json,
      contextName,
      org,
    });
  }
}

function parsePlatformUser(
  user: string
): { platform: string; userId: string } | null {
  const colonIndex = user.indexOf(":");
  const platform = user.slice(0, colonIndex).trim();
  const userId = user.slice(colonIndex + 1).trim();
  if (colonIndex === -1 || !platform || !userId) return null;
  return { platform, userId };
}

async function sendViaPlatform(
  gatewayUrl: string,
  authToken: string,
  opts: {
    agentId?: string;
    platform: string;
    userId: string;
    message: string;
    thread?: string;
    json?: boolean;
    org?: string;
  }
): Promise<void> {
  const agentId = opts.agentId || `test-${opts.platform}`;
  const body: Record<string, any> = {
    platform: opts.platform,
    content: opts.message,
  };

  const chatTarget = CHAT_TARGETS[opts.platform];
  if (chatTarget) {
    body[opts.platform] = {
      [chatTarget.key]: opts.userId,
      ...(chatTarget.includeThread ? { thread: opts.thread } : {}),
    };
  }

  const res = await fetch(
    `${gatewayUrl}/api/v1/agents/${encodeURIComponent(agentId)}/messages`,
    {
      method: "POST",
      headers: agentApiHeaders(authToken, opts.org, {
        "Content-Type": "application/json",
      }),
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) {
    const resBody = await res.text().catch(() => "");
    console.error(
      chalk.red(`\n  Failed to send message (${res.status}): ${resBody}\n`)
    );
    process.exit(1);
  }

  const result = (await res.json()) as {
    success: boolean;
    agentId?: string;
    messageId: string;
    eventsUrl?: string;
    queued?: boolean;
  };

  if (result.eventsUrl) {
    if (!result.messageId)
      throw new Error("Message response omitted its message ID");
    const sseUrl = result.eventsUrl.startsWith("http")
      ? result.eventsUrl
      : `${gatewayUrl}${result.eventsUrl}`;

    const sseController = new AbortController();
    await streamResponse(sseUrl, authToken, sseController, {
      expectedMessageId: result.messageId,
      json: opts.json,
      org: opts.org,
    });
  } else {
    console.log(
      chalk.dim(
        `  Message sent via ${opts.platform}. Response will appear on the platform.\n`
      )
    );
  }
}

interface ApiSendOptions {
  agentId?: string;
  message: string;
  thread?: string;
  dryRun?: boolean;
  forceNew?: boolean;
  json?: boolean;
  contextName?: string;
  org?: string;
}

interface ApiSession {
  agentId: string;
  token: string;
}

async function createSession(
  gatewayUrl: string,
  authToken: string,
  opts: {
    agentId?: string;
    thread?: string;
    dryRun?: boolean;
    forceNew?: boolean;
    org?: string;
  }
): Promise<ApiSession> {
  const createBody: Record<string, any> = {};
  if (opts.agentId) createBody.agentId = opts.agentId;
  if (opts.thread) createBody.thread = opts.thread;
  if (opts.dryRun) createBody.dryRun = true;
  if (opts.forceNew) createBody.forceNew = true;

  const createRes = await fetch(`${gatewayUrl}/api/v1/agents`, {
    method: "POST",
    headers: agentApiHeaders(authToken, opts.org, {
      "Content-Type": "application/json",
    }),
    body: JSON.stringify(createBody),
  });

  if (!createRes.ok) {
    const body = await createRes.text().catch(() => "");
    if (createRes.status === 401) {
      console.error(
        chalk.red("\n  Authentication required. Run `lobu login`.\n")
      );
      process.exit(1);
    }
    console.error(
      chalk.red(`\n  Failed to create session (${createRes.status}): ${body}\n`)
    );
    process.exit(1);
  }

  return (await createRes.json()) as ApiSession;
}

async function sendViaApi(
  gatewayUrl: string,
  authToken: string,
  opts: ApiSendOptions
): Promise<void> {
  const session = await createSession(gatewayUrl, authToken, {
    agentId: opts.agentId,
    thread: opts.thread,
    dryRun: opts.dryRun,
    forceNew: opts.forceNew,
    org: opts.org,
  });

  const base = `${gatewayUrl}/api/v1/agents/${session.agentId}`;
  const sseUrl = `${base}/events`;
  const messagesUrl = `${base}/messages`;

  const messageId = randomUUID();
  const sseController = new AbortController();
  // Observe the stream immediately so an SSE failure during POST cannot become
  // an unhandled rejection. Every send outcome releases the subscription.
  const streaming = streamResponse(sseUrl, session.token, sseController, {
    expectedMessageId: messageId,
    json: opts.json,
    org: opts.org,
  }).then(
    () => ({ error: undefined }),
    (error: unknown) => ({ error })
  );

  try {
    const msgRes = await fetch(messagesUrl, {
      method: "POST",
      headers: agentApiHeaders(session.token, opts.org, {
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({ content: opts.message, messageId }),
    });

    if (!msgRes.ok) {
      const body = await msgRes.text().catch(() => "");
      throw new Error(`Failed to send message (${msgRes.status}): ${body}`);
    }
    const result = await streaming;
    if (result.error) throw result.error;
  } finally {
    sseController.abort();
    await streaming;
  }

  if (opts.contextName && opts.agentId) {
    await setLastThread(opts.contextName, opts.org, opts.agentId, opts.thread);
  }
}

async function resolveAgentId(cwd: string): Promise<string | undefined> {
  try {
    const { project } = await loadProjectConfig(cwd);
    return project.agents[0]?.id;
  } catch {
    return undefined;
  }
}

async function writeStdout(text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(text, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function writeStderr(text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stderr.write(text, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

interface StreamOptions {
  expectedMessageId: string;
  json?: boolean;
  org?: string;
}

// Ten minutes of the agent saying nothing at all. Comfortably clears a chain
// of `os.shell` calls at their 150s ceiling plus model latency, while still
// bounding a run that died server-side without a terminal event — the case
// the gateway's unconditional 30s heartbeat would otherwise mask forever.
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

function resolveIdleTimeoutMs(): number {
  const raw = process.env.LOBU_CHAT_IDLE_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_IDLE_TIMEOUT_MS;
}

// Delay before a dropped event stream is reopened, doubled up to the maximum
// until the agent is heard from again.
const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 5_000;

interface SseFrame {
  event: string;
  /** The gateway's resume cursor, echoed back as `Last-Event-ID`. */
  id: string;
  data: string;
}

/**
 * Whole frames only: the gateway writes `id:` last, so an event cut off before
 * its blank line is left for the next connection to replay.
 */
async function* readFrames(
  body: ReadableStream<Uint8Array>,
  wait: <T>(operation: Promise<T>) => Promise<T>
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let frame: SseFrame = { event: "", id: "", data: "" };
  try {
    while (true) {
      const { done, value } = await wait(reader.read());
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("event: ")) frame.event = line.slice(7).trim();
        else if (line.startsWith("id: ")) frame.id = line.slice(4).trim();
        else if (line.startsWith("data: ")) frame.data = line.slice(6);
        else if (line === "") {
          if (frame.event) yield frame;
          frame = { event: "", id: "", data: "" };
        }
      }
    }
  } finally {
    // Release the connection now; otherwise it stays open until GC.
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * What is still to print when a turn completes after a reconnect. `printed` is
 * what the terminal already shows and `held` the text received since, which
 * may miss a part or, when the turn ran again, start over. `finalText` is the
 * whole answer, but without anything the agent said before its last tool call.
 */
function unprintedReply(
  printed: string,
  held: string,
  finalText: string
): string {
  const missingFrom = (shown: string) => {
    let overlap = Math.min(shown.length, finalText.length);
    while (!shown.endsWith(finalText.slice(0, overlap))) overlap -= 1;
    return finalText.slice(overlap);
  };
  return finalText.includes(held)
    ? missingFrom(printed)
    : held + missingFrom(printed + held);
}

async function streamResponse(
  sseUrl: string,
  token: string,
  controller: AbortController,
  options: StreamOptions
): Promise<void> {
  // How long the AGENT may go quiet, not the socket.
  //
  // The distinction is the whole design. The gateway heartbeats a `ping` every
  // 30s for as long as the connection is open, whether or not a run is still
  // alive (routes/public/agent.ts), so a deadline reset by any traffic would
  // be held open forever by heartbeats alone if a run died without emitting a
  // terminal event. Only substantive events postpone it.
  //
  // Correspondingly generous: a single `os.shell` call may legitimately run
  // 150s with nothing to report, and an agent can chain several. A dropped
  // connection is reopened within the same allowance, so it also bounds the
  // wait for a gateway that never comes back.
  const IDLE_TIMEOUT_MS = resolveIdleTimeoutMs();

  let idleTimedOut = false;
  const abortIdle = () => {
    idleTimedOut = true;
    controller.abort();
  };

  // A budget of network silence, spent only while actually waiting on the
  // socket and refilled only by the agent saying something.
  //
  // It has to be a budget rather than a deadline measured from the last event.
  // Heartbeats mean many short waits rather than one long one, so each wait
  // must draw down a shared allowance instead of restarting a full one — and
  // wall-clock since the last event would charge the budget for time spent
  // rendering output or waiting for a human at an approval prompt, aborting a
  // perfectly healthy turn.
  let idleBudgetMs = IDLE_TIMEOUT_MS;
  let retryDelayMs = RECONNECT_MIN_MS;

  /** A `ping` is the connection talking, not the agent; it refills nothing. */
  const noteAgentActivity = (event: string) => {
    if (event === "ping") return;
    idleBudgetMs = IDLE_TIMEOUT_MS;
    retryDelayMs = RECONNECT_MIN_MS;
  };

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdleTimer = () => {
    if (idleTimer === undefined) return;
    clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const waitForStream = async <T>(operation: Promise<T>): Promise<T> => {
    clearIdleTimer();
    const waitStartedAt = Date.now();
    idleTimer = setTimeout(abortIdle, idleBudgetMs);
    try {
      return await operation;
    } finally {
      clearIdleTimer();
      // Charge only the time spent inside this wait. Everything after it —
      // rendering to stdout — is this client being slow, not the agent going
      // quiet.
      idleBudgetMs = Math.max(0, idleBudgetMs - (Date.now() - waitStartedAt));
    }
  };

  let connections = 0;
  /** Whether the latest of them is still open. */
  let live = false;
  let refusedStatus: number | undefined;
  let lastEventId: string | undefined;
  // Replicas can deliver slightly out of cursor order, so a resume may repeat
  // an event. A repeat is neither printed nor counted as agent activity.
  const handled = new Set<string>();
  // Events without a cursor (an older gateway) leave no point to resume from.
  let resumable = true;

  /** The turn's events, across as many connections as they take. */
  async function* receive(): AsyncGenerator<SseFrame> {
    while (true) {
      try {
        const res = await waitForStream(
          fetch(sseUrl, {
            headers: agentApiHeaders(
              token,
              options.org,
              lastEventId ? { "Last-Event-ID": lastEventId } : undefined
            ),
            signal: controller.signal,
          })
        );
        if (res.ok && res.body) {
          connections += 1;
          live = true;
          yield* readFrames(res.body, waitForStream);
        } else if (connections === 0) {
          console.error(
            chalk.red(`\n  SSE connection failed (${res.status})\n`)
          );
          process.exit(1);
        } else {
          await res.body?.cancel();
          if (![502, 503, 504].includes(res.status)) {
            refusedStatus = res.status;
            return;
          }
        }
      } catch (error) {
        if (connections === 0 || controller.signal.aborted) throw error;
      }
      live = false;
      if (!resumable) return;
      await waitForStream(
        sleep(retryDelayMs, undefined, { signal: controller.signal })
      );
      retryDelayMs = Math.min(retryDelayMs * 2, RECONNECT_MAX_MS);
    }
  }

  let outputText = "";
  // Text received after a reconnect may follow a gap, so it is not printed
  // until the terminal event shows what is missing.
  let heldText = "";
  const releaseHeldText = () => writeStdout(heldText);
  const failStream = async (message: string) => {
    await releaseHeldText();
    await writeStderr(chalk.red(`\n  ${message}\n`));
    process.exitCode = 1;
  };
  const closedMessage =
    "Stream closed before the agent finished. The turn may still be running server-side.";

  try {
    let sawFileUploadedEvent = false;
    let sawSandboxLink = false;

    for await (const frame of receive()) {
      const currentEvent = frame.event;
      const data = parseJSON(frame.data);
      if (!data) continue;
      const transportEvent =
        currentEvent === "connected" || currentEvent === "ping";
      const interactionEvent = [
        "tool-approval",
        "question",
        "link-button",
        "suggestion",
      ].includes(currentEvent);
      const matches = interactionEvent
        ? data.turnMessageId === options.expectedMessageId
        : data.messageId === options.expectedMessageId ||
          ((currentEvent === "complete" ||
            currentEvent === "error" ||
            currentEvent === "ephemeral") &&
            Array.isArray(data.processedMessageIds) &&
            data.processedMessageIds.includes(options.expectedMessageId));
      if (frame.id) {
        const key = `${frame.id} ${frame.event} ${frame.data}`;
        if (handled.has(key)) continue;
        handled.add(key);
        lastEventId = frame.id;
      } else if (!transportEvent) {
        resumable = false;
      }
      if (!transportEvent && !matches) continue;
      if (currentEvent === "connected" && connections > 1) continue;
      if (matches) noteAgentActivity(currentEvent);

      if (options.json) {
        await writeStdout(
          `${JSON.stringify({ event: currentEvent, ...data })}\n`
        );
        if (
          currentEvent === "complete" ||
          currentEvent === "error" ||
          currentEvent === "ephemeral"
        ) {
          if (currentEvent === "error") process.exitCode = 1;
          controller.abort();
          return;
        }
        continue;
      }

      switch (currentEvent) {
        case "output":
          if (typeof data.content === "string") {
            if (data.content.includes("sandbox:/")) {
              sawSandboxLink = true;
            }
            if (connections > 1) {
              heldText += data.content;
            } else {
              outputText += data.content;
              await writeStdout(data.content);
            }
          }
          break;
        case "ephemeral":
          await releaseHeldText();
          if (typeof data.content === "string") {
            await writeStderr(`\n${renderMarkdown(data.content)}\n`);
          }
          controller.abort();
          return;
        case "tool-approval":
        case "link-button":
        case "question":
        case "suggestion":
        case "file-uploaded":
          if (currentEvent === "file-uploaded") {
            sawFileUploadedEvent = true;
          }
          await writeStderr(
            `${JSON.stringify({ event: currentEvent, ...data })}\n`
          );
          break;
        case "complete":
          // Batch members may have no matching deltas. The terminal reply
          // is authoritative and also repairs a missed suffix on reconnect.
          if (connections > 1) {
            const finalText =
              typeof data.finalText === "string" ? data.finalText : "";
            await writeStdout(unprintedReply(outputText, heldText, finalText));
          } else if (
            typeof data.finalText === "string" &&
            data.finalText.startsWith(outputText)
          ) {
            await writeStdout(data.finalText.slice(outputText.length));
          }
          await writeStdout("\n");
          if (sawSandboxLink && !sawFileUploadedEvent) {
            await writeStderr(
              chalk.red(
                "\n  Warning: assistant output contained a sandbox/local file link, but no file-uploaded event was emitted. Treat this as a failed file-delivery attempt.\n"
              )
            );
          }
          controller.abort();
          return;
        case "error":
          await releaseHeldText();
          await writeStdout("\n");
          await writeStderr(
            chalk.red(`\n  Agent error: ${String(data.error)}\n`)
          );
          // Surface the failure to the shell — a script wrapping `lobu chat`
          // must not see exit 0 when the agent run errored.
          process.exitCode = 1;
          controller.abort();
          return;
      }
    }
    await failStream(
      refusedStatus === undefined
        ? closedMessage
        : `SSE connection failed (${refusedStatus})`
    );
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      // Every terminal event (complete / error / ephemeral) aborts deliberately
      // before returning, so an abort we did not schedule is a stalled stream.
      // Reporting it as success would tell a wrapping script the turn finished.
      if (!idleTimedOut) return;
      const timeoutLabel =
        IDLE_TIMEOUT_MS % 1000 === 0
          ? `${IDLE_TIMEOUT_MS / 1000}s`
          : `${IDLE_TIMEOUT_MS}ms`;
      await failStream(
        connections > 0 && !live
          ? closedMessage
          : `Stream timed out: no data from the agent for ${timeoutLabel}. The turn may still be running server-side.`
      );
      return;
    }
    throw err;
  }
}

function parseJSON(str: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(str);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
