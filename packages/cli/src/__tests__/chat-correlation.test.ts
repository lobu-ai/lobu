import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chatCommand } from "../commands/chat.js";

const stdoutWrite = process.stdout.write;
const stderrWrite = process.stderr.write;
const token = process.env.LOBU_API_TOKEN;
const idle = process.env.LOBU_CHAT_IDLE_TIMEOUT_MS;
let savedThreads: string | undefined;
beforeEach(() => {
  savedThreads = undefined;
  const readFile = fs.readFile;
  spyOn(fs, "readFile").mockImplementation((async (path, options) => {
    if (!String(path).endsWith("threads.json")) return readFile(path, options);
    if (savedThreads === undefined) throw new Error("ENOENT");
    return savedThreads;
  }) as typeof fs.readFile);
  // Keep the thread store across invocations without touching personal config.
  spyOn(fs, "mkdir").mockResolvedValue(undefined);
  spyOn(fs, "writeFile").mockImplementation(async (_path, data) => {
    savedThreads = String(data);
  });
});

afterEach(() => {
  mock.restore();
  process.stdout.write = stdoutWrite;
  process.stderr.write = stderrWrite;
  process.exitCode = 0;
  if (token === undefined) delete process.env.LOBU_API_TOKEN;
  else process.env.LOBU_API_TOKEN = token;
  if (idle === undefined) delete process.env.LOBU_CHAT_IDLE_TIMEOUT_MS;
  else process.env.LOBU_CHAT_IDLE_TIMEOUT_MS = idle;
});

type Event = { event: string; data: Record<string, unknown> };
const frame = ({ event, data }: Event) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

async function runChat(
  reply: (id: string) => Event[],
  options: {
    json?: boolean;
    thread?: string;
    new?: boolean;
    continue?: boolean;
    user?: string;
    org?: string;
  } = {},
  staleTraffic = false
) {
  process.env.LOBU_API_TOKEN = "synthetic-token";
  process.env.LOBU_CHAT_IDLE_TIMEOUT_MS = "150";
  const output = { stdout: "", stderr: "" };
  for (const key of ["stdout", "stderr"] as const) {
    process[key].write = ((chunk: unknown, cb?: unknown) => {
      output[key] += String(chunk);
      if (typeof cb === "function") cb();
      return true;
    }) as typeof process.stdout.write;
  }
  const requests: Record<string, unknown>[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  let subscribed = false;
  let cancelled = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Event[] = [];
  const send = (event: Event) => stream.enqueue(encoder.encode(frame(event)));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/events")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              subscribed = true;
              send({
                event: "output",
                data: { messageId: "old", content: "OLD ANSWER" },
              });
              send({ event: "complete", data: { messageId: "old" } });
              send({ event: "complete", data: {} });
              for (const event of pending) send(event);
              if (staleTraffic)
                timer = setInterval(() => {
                  try {
                    send({
                      event: "status",
                      data: { messageId: "old", status: "working" },
                    });
                  } catch {
                    clearInterval(timer);
                  }
                }, 10);
            },
            cancel() {
              cancelled = true;
              clearInterval(timer);
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } }
        );
      }
      const body = (await request.json()) as Record<string, unknown>;
      requests.push(body);
      if (path.endsWith("/agents"))
        return Response.json({
          agentId: "synthetic-session",
          token: "synthetic-session-token",
        });
      const id = options.user
        ? "synthetic-platform-message"
        : String(body.messageId);
      pending = reply(id);
      if (subscribed) for (const event of pending) send(event);
      return Response.json({
        success: true,
        messageId: id,
        ...(options.user
          ? { eventsUrl: "/api/v1/agents/synthetic-session/events" }
          : {}),
      });
    },
  });
  try {
    await chatCommand("/tmp", "NEW QUESTION", {
      gateway: `http://127.0.0.1:${server.port}`,
      agent: "synthetic-agent",
      org: "synthetic-org",
      context: "synthetic-context",
      ...options,
    });
    // Let the server observe cancellation of the HTTP response body.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {
      ...output,
      requests,
      subscribed,
      cancelled,
      exitCode: process.exitCode ?? 0,
    };
  } finally {
    clearInterval(timer);
    await server.stop(true);
  }
}

describe("chat request correlation over HTTP", () => {
  for (const options of [
    {},
    { json: true },
    { thread: "synthetic-thread" },
    { new: true },
    { continue: true },
  ]) {
    test(`ignores replay and completes the submitted request ${JSON.stringify(options)}`, async () => {
      const result = await runChat(
        (id) => [
          {
            event: "output",
            data: { messageId: id, content: "CURRENT ANSWER" },
          },
          {
            event: "complete",
            data: { messageId: id, finalText: "CURRENT ANSWER" },
          },
        ],
        options
      );
      expect(result.stdout).not.toContain("OLD ANSWER");
      expect(result.stdout).toContain("CURRENT ANSWER");
      expect(result.requests[1]?.messageId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.exitCode).toBe(0);
      expect(result.cancelled).toBe(true);
    });
  }
  test("batch membership accepts the terminal answer and rejects unrelated batches", async () => {
    const result = await runChat((id) => [
      {
        event: "complete",
        data: {
          messageId: "other",
          processedMessageIds: ["unrelated"],
          finalText: "WRONG BATCH",
        },
      },
      {
        event: "complete",
        data: {
          messageId: "batch-owner",
          processedMessageIds: ["batch-owner", id],
          finalText: "BATCH ANSWER",
        },
      },
    ]);
    expect(result.stdout).toBe("BATCH ANSWER\n");
    expect(result.exitCode).toBe(0);
  });
  test("cards match their originating request rather than their delivery ID", async () => {
    const result = await runChat(
      (id) => [
        {
          event: "tool-approval",
          data: {
            messageId: "old-card",
            turnMessageId: "old",
            requestId: "old-approval",
          },
        },
        {
          event: "tool-approval",
          data: {
            messageId: "new-card",
            turnMessageId: id,
            requestId: "current-approval",
          },
        },
        { event: "complete", data: { messageId: id } },
      ],
      { json: true }
    );
    expect(result.stdout).toContain("current-approval");
    expect(result.stdout).not.toContain("old-approval");
    expect(result.exitCode).toBe(0);
  });
  for (const json of [false, true]) {
    for (const terminal of ["error", "ephemeral"]) {
      test(`${terminal} terminates in ${json ? "JSON" : "normal"} mode`, async () => {
        const result = await runChat(
          (id) => [
            {
              event: terminal,
              data: {
                messageId: id,
                error: "synthetic failure",
                content: "sign in",
              },
            },
          ],
          { json }
        );
        expect(result.exitCode).toBe(terminal === "error" ? 1 : 0);
        expect(result.stderr).not.toContain("timed out");
        expect(result.cancelled).toBe(true);
      });
    }
  }
  test("stale activity cannot renew the idle budget", async () => {
    const result = await runChat(() => [], {}, true);
    expect(result.stderr).toContain("timed out");
    expect(result.exitCode).toBe(1);
  });
  test("platform replies use the returned request ID", async () => {
    const result = await runChat(
      (id) => [
        {
          event: "complete",
          data: { messageId: id, finalText: "PLATFORM ANSWER" },
        },
      ],
      { user: "slack:synthetic-channel" }
    );
    expect(result.stdout).toBe("PLATFORM ANSWER\n");
    expect(result.exitCode).toBe(0);
  });

  test("saved API threads stay in their organization when resuming or clearing", async () => {
    const reply = (id: string): Event[] => [
      { event: "complete", data: { messageId: id } },
    ];
    const first = await runChat(reply, { new: true, org: "synthetic-org-a" });
    const second = await runChat(reply, { new: true, org: "synthetic-org-b" });
    const threadA = first.requests[0]?.thread;
    const threadB = second.requests[0]?.thread;
    expect(threadA).toBeString();
    expect(threadB).toBeString();
    expect(threadA).not.toBe(threadB);

    const resumedA = await runChat(reply, {
      continue: true,
      org: "synthetic-org-a",
    });
    const resumedB = await runChat(reply, {
      continue: true,
      org: "synthetic-org-b",
    });
    expect(resumedA.requests[0]?.thread).toBe(threadA);
    expect(resumedB.requests[0]?.thread).toBe(threadB);

    await runChat(reply, { org: "synthetic-org-a" });
    const clearedA = await runChat(reply, {
      continue: true,
      org: "synthetic-org-a",
    });
    const preservedB = await runChat(reply, {
      continue: true,
      org: "synthetic-org-b",
    });
    expect(clearedA.requests[0]?.thread).toBeUndefined();
    expect(preservedB.requests[0]?.thread).toBe(threadB);
  });

  test("saved API threads never become Slack destinations", async () => {
    const reply = (id: string): Event[] => [
      { event: "complete", data: { messageId: id } },
    ];
    const api = await runChat(reply, { new: true });
    const apiThread = api.requests[0]?.thread;
    expect(apiThread).toBeString();

    const slack = await runChat(reply, {
      user: "slack:synthetic-channel",
      continue: true,
    });
    expect(slack.requests[0]?.slack).toEqual({ channel: "synthetic-channel" });

    const threadedSlack = await runChat(reply, {
      user: "slack:synthetic-channel",
      continue: true,
      thread: "1234567890.123456",
    });
    expect(threadedSlack.requests[0]?.slack).toEqual({
      channel: "synthetic-channel",
      thread: "1234567890.123456",
    });
    const resumed = await runChat(reply, { continue: true });
    expect(resumed.requests[0]?.thread).toBe(apiThread);
  });
});

test("batched ephemeral terminates only its member request", async () => {
  const result = await runChat(
    (id) => [
      {
        event: "ephemeral",
        data: {
          messageId: "other",
          processedMessageIds: ["unrelated"],
          content: "OLD NOTICE",
        },
      },
      {
        event: "ephemeral",
        data: {
          messageId: "batch-owner",
          processedMessageIds: [id],
          content: "CURRENT NOTICE",
        },
      },
    ],
    { json: true }
  );
  expect(result.stdout).toContain("CURRENT NOTICE");
  expect(result.stdout).not.toContain("OLD NOTICE");
  expect(result.exitCode).toBe(0);
});

describe("chat reconnects a dropped event stream", () => {
  type Connection = {
    id: string;
    /** Writes one event the way the gateway does, with its cursor last. */
    send(event: string, data: Record<string, unknown>, cursor?: number): void;
    write(text: string): void;
    end(): void;
    reset(): void;
    refuse(status: number): void;
  };

  /** Runs one chat; the nth connection to the stream is handled by `script[n]`, the last one repeating. */
  async function runDropped(
    script: ((connection: Connection) => unknown)[],
    options: { json?: boolean; idleMs?: number } = {}
  ) {
    process.env.LOBU_API_TOKEN = "synthetic-token";
    process.env.LOBU_CHAT_IDLE_TIMEOUT_MS = String(options.idleMs ?? 4000);
    const output = { stdout: "", stderr: "" };
    for (const key of ["stdout", "stderr"] as const) {
      process[key].write = ((chunk: unknown, cb?: unknown) => {
        output[key] += String(chunk);
        if (typeof cb === "function") cb();
        return true;
      }) as typeof process.stdout.write;
    }
    const cursors: (string | undefined)[] = [];
    let posted: (id: string) => void;
    const messageId = new Promise<string>((resolve) => {
      posted = resolve;
    });
    const server = createServer(async (request, response) => {
      if (request.url?.endsWith("/events")) {
        const handle = script[Math.min(cursors.length, script.length - 1)];
        cursors.push(request.headers["last-event-id"] as string | undefined);
        const id = await messageId;
        const open = () => {
          if (response.headersSent) return;
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.write("event: connected\ndata: {}\n\n");
        };
        await handle?.({
          id,
          write: (text) => response.write(text),
          send(event, data, cursor) {
            open();
            const body = JSON.stringify({ messageId: id, ...data });
            const idLine = cursor === undefined ? "" : `\nid: ${cursor}`;
            response.write(`event: ${event}\ndata: ${body}${idLine}\n\n`);
          },
          end() {
            open();
            response.end();
          },
          reset: () => request.socket.resetAndDestroy(),
          refuse: (status) => response.writeHead(status).end(),
        });
        return;
      }
      let raw = "";
      for await (const chunk of request) raw += chunk;
      response.setHeader("Content-Type", "application/json");
      if (request.url?.endsWith("/agents")) {
        response.end('{"agentId":"synthetic-session","token":"synthetic"}');
        return;
      }
      posted(JSON.parse(raw).messageId);
      response.end('{"success":true}');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const startedAt = Date.now();
    try {
      await chatCommand("/tmp", "QUESTION", {
        gateway: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        agent: "synthetic-agent",
        org: "synthetic-org",
        context: "synthetic-context",
        json: options.json,
      });
      return {
        ...output,
        cursors,
        elapsedMs: Date.now() - startedAt,
        exitCode: process.exitCode ?? 0,
      };
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  test("resumes from the last event after the stream ends mid-turn", async () => {
    const result = await runDropped([
      (c) => {
        c.send("output", { content: "Let me check. " }, 101);
        c.send("output", { content: "The answer" }, 102);
        c.end();
      },
      (c) => {
        // 102 again: replicas can deliver slightly out of cursor order.
        c.send("output", { content: "The answer" }, 102);
        c.send("output", { content: " is 42." }, 103);
        c.send("complete", { finalText: "The answer is 42." }, 104);
      },
    ]);
    expect(result).toMatchObject({
      stdout: "Let me check. The answer is 42.\n",
      stderr: "",
      cursors: [undefined, "102"],
      exitCode: 0,
    });
  });

  test("retries a socket reset and a gateway that is not ready yet", async () => {
    const result = await runDropped([
      async (c) => {
        c.send("output", { content: "Half" }, 101);
        await settle();
        c.reset();
      },
      (c) => c.refuse(503),
      (c) => c.reset(),
      (c) => c.send("complete", { finalText: "Half and half" }, 102),
    ]);
    expect(result).toMatchObject({
      stdout: "Half and half\n",
      stderr: "",
      cursors: [undefined, "101", "101", "101"],
      exitCode: 0,
    });
  });

  test("an event cut before its cursor is replayed, not printed twice", async () => {
    const result = await runDropped([
      (c) => {
        c.send("output", { content: "one" }, 101);
        c.write(
          `event: output\ndata: ${JSON.stringify({ messageId: c.id, content: " two" })}\n`
        );
        c.end();
      },
      (c) => {
        c.send("output", { content: " two" }, 102);
        c.send("complete", {}, 103);
      },
    ]);
    expect(result.cursors).toEqual([undefined, "101"]);
    expect(result.stdout).toBe("one two\n");
  });

  // What the new replica can still replay varies: nothing, only the tail, or a
  // turn that was run again from the start.
  for (const [name, replayed, finalText, expected] of [
    ["the backlog is gone", [], "AB C D", "AB C D\n"],
    ["the backlog lost its start", [" D"], "AB C D", "AB C D\n"],
    ["the turn ran again", ["AB", " C D"], "AB C D", "AB C D\n"],
    ["the answer came later", ["-check. ", "AB"], "ABC", "AB-check. ABC\n"],
    ["no final text is sent", [" C"], undefined, "AB C\n"],
  ] as const) {
    test(`prints the reply once when ${name}`, async () => {
      const result = await runDropped([
        (c) => {
          c.send("output", { content: "AB" }, 101);
          c.end();
        },
        (c) => {
          let cursor = 200;
          for (const content of replayed)
            c.send("output", { content }, ++cursor);
          c.send("complete", { finalText }, ++cursor);
        },
      ]);
      expect(result).toMatchObject({ stdout: expected, exitCode: 0 });
    });
  }

  test("keeps text received after a reconnect when the turn fails", async () => {
    const result = await runDropped([
      (c) => {
        c.send("output", { content: "one" }, 101);
        c.end();
      },
      (c) => {
        c.send("output", { content: " two" }, 102);
        c.send("error", { error: "SYNTHETIC FAILURE" }, 103);
      },
    ]);
    expect(result.stdout).toBe("one two\n");
    expect(result.stderr).toContain("SYNTHETIC FAILURE");
    expect(result.exitCode).toBe(1);
  });

  test("--json prints each event once", async () => {
    const result = await runDropped(
      [
        (c) => {
          c.send("output", { content: "one" }, 101);
          c.end();
        },
        (c) => {
          c.send("output", { content: "one" }, 101);
          c.send("output", { content: " two" }, 102);
          c.send("complete", { finalText: "one two" }, 103);
        },
      ],
      { json: true }
    );
    const events = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.map((e) => [e.event, e.content ?? e.finalText])).toEqual([
      ["connected", undefined],
      ["output", "one"],
      ["output", " two"],
      ["complete", "one two"],
    ]);
  });

  test("gives up with the closed message when the server never comes back", async () => {
    const result = await runDropped(
      [
        (c) => {
          c.send("output", { content: "partial" }, 101);
          c.end();
        },
        (c) => c.reset(),
      ],
      { idleMs: 1200 }
    );
    expect(result.cursors.length).toBeGreaterThan(1);
    expect(result.stdout).toBe("partial");
    expect(result.stderr).toContain("closed before the agent finished");
    expect(result.exitCode).toBe(1);
  });

  test("stops when a reconnect is refused", async () => {
    for (const status of [401, 403, 404]) {
      const result = await runDropped([
        (c) => {
          c.send("output", { content: "partial" }, 101);
          c.end();
        },
        (c) => c.refuse(status),
      ]);
      expect(result.cursors).toEqual([undefined, "101"]);
      expect(result.stderr).toContain(`SSE connection failed (${status})`);
      expect(result.exitCode).toBe(1);
      process.exitCode = 0;
    }
  });

  test("reconnecting and replayed events do not extend the idle budget", async () => {
    // Every connection opens, repeats what was already delivered, and drops.
    const result = await runDropped(
      [
        (c) => {
          c.send("output", { content: "partial" }, 101);
          c.end();
        },
      ],
      { idleMs: 1200 }
    );
    expect(result.cursors.length).toBeGreaterThan(1);
    expect(result.elapsedMs).toBeLessThan(2500);
    expect(result.stdout).toBe("partial");
    expect(result.stderr).toContain("closed before the agent finished");
    expect(result.exitCode).toBe(1);
  });
});
