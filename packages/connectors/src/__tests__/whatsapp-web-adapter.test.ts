import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { whatsAppWebAdapterProgram } from "../whatsapp-web-adapter.js";
import WhatsAppWebConnector from "../whatsapp_web.js";
import {
  WHATSAPP_ADAPTER_INSTALL,
  WHATSAPP_ADAPTER_VERSION,
  whatsAppAdapterInstall,
} from "../whatsapp-web-helpers.js";

function bindAccount(adapter: any, account: string) {
  const invoke = adapter.invoke;
  adapter.invoke = (request: any) =>
    invoke({ account_id: account, ...request });
  return adapter;
}

/**
 * The connector ships this adapter by serialising the function with
 * Function.prototype.toString() and evaluating `(<source>)()` in the page.
 * That works only while every binding the function needs lives INSIDE it —
 * a constant hoisted to module scope would disappear from the serialised
 * source and the page would throw a ReferenceError at runtime, with nothing
 * failing at build or type-check time.
 *
 * These tests make that failure loud and local.
 */
describe("whatsAppWebAdapterProgram serialisation", () => {
  const source = whatsAppWebAdapterProgram.toString();

  it("carries no helper the program never calls", () => {
    // Everything here lives INSIDE one function, so knip and the bundler both
    // see a single used export and cannot flag an unused inner helper. Three
    // consecutive reviews found dead helpers in this file for exactly that
    // reason; this closes the gap. Every serialised byte is shipped to the
    // page on every injection, so an uncalled helper is pure payload.
    const declared = [...source.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)].map(
      (match) => match[1],
    );
    expect(declared.length).toBeGreaterThan(20);

    // The outer program function is referenced by the connector, not by itself.
    const inner = [...new Set(declared)].filter(
      (name) => name !== "whatsAppWebAdapterProgram",
    );
    const unreferenced = inner.filter((name) => {
      const uses = source.match(new RegExp(`\\b${name}\\b`, "g")) ?? [];
      const declarations =
        source.match(new RegExp(`function\\s+${name}\\s*\\(`, "g")) ?? [];
      return uses.length === declarations.length;
    });
    expect(unreferenced).toEqual([]);
  });

  it("serialises to a self-contained program that installs the adapter", () => {
    // Evaluate the serialised source the way the connector does, against a
    // stub page. If any binding escaped to module scope this throws
    // ReferenceError instead of installing the global.
    const globals: Record<string, unknown> = {};
    const page = {
      globalThis: globals,
      document: {
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {
          /* inert page-global stub */
        },
      },
      window: {
        require: () => null,
        addEventListener: () => {
          /* inert page-global stub */
        },
      },
      location: { origin: "https://web.whatsapp.com" },
      setTimeout: () => 0,
      clearTimeout: () => {
        /* inert page-global stub */
      },
    };

    const run = new Function(
      ...Object.keys(page),
      `"use strict";${WHATSAPP_ADAPTER_INSTALL};`
    );
    expect(() => run(...Object.values(page))).not.toThrow();

    const installed = globals.__owlettoWhatsAppAdapterV1 as
      | { version: string; invoke: unknown }
      | undefined;
    expect(installed).toBeDefined();
    expect(typeof installed?.invoke).toBe("function");
  });

  it("references no identifier from its module scope", () => {
    // Belt and braces: the only free identifiers the serialised source may
    // carry are page globals. A module-scope import or constant leaking in
    // would show up here even if the stub above happened to tolerate it.
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(\s*["']/);
  });

  it("still exposes the operations the connector dispatches", () => {
    // Every op here must be reachable from whatsapp_web.ts — `execute()`
    // admits only `search_messages` and WRITE_ACTIONS, readiness uses `probe`,
    // the feed reader uses `read_messages`, and observation uses
    // `observe_messages`/`listen`/`publish_changes`.
    for (const op of [
      "probe",
      "observe_messages",
      "listen",
      "publish_changes",
      "read_messages",
      "search_messages",
      "draft_message",
      "send_message",
      "edit_message",
      "react_message",
      "revoke_message",
    ]) {
      expect(source).toContain(`"${op}"`);
    }
  });

  it("has no history-import or media-download operation", () => {
    // WhatsApp is live-only: nothing collects history or downloads media to
    // store, so the page must not offer either.
    for (const op of ["collect", "download_media"]) {
      expect(source).not.toContain(`"${op}"`);
    }
  });

  it("attaches only through a feed listener and has no page polling loop", () => {
    expect(source).toContain('request.op === "listen"');
    expect(source).toContain('collection.on("add", state.onAdd)');
    expect(source).toContain('collection.off("add", state.onAdd)');
    expect(source).not.toContain("setInterval");
  });

  it("keeps every binding inside the function — no module-scope declarations", () => {
    // The runtime test above only exercises the INSTALL path, so a helper
    // hoisted out of the function and used only by an op would survive it and
    // fail later in the page. This checks the invariant at its source instead:
    // the module may contain NOTHING at top level but the exported function.
    // Verified by mutation — both a hoisted `const` and a hoisted `function`
    // fail this test.
    //
    // (A hoisted simple `const` is in fact constant-folded into the body by the
    // bundler and would still work, but it is not worth distinguishing: the rule
    // "nothing at module scope" is easy to honour and leaves no judgement call.)
    const file = readFileSync(
      new URL("../whatsapp-web-adapter.js", import.meta.url),
      "utf8"
    );
    const withoutBlockComments = file.replace(/\/\*[\s\S]*?\*\//g, "");
    const topLevel = withoutBlockComments
      .split("\n")
      .filter((line) => line.length > 0 && !/^[\s\t]/.test(line))
      .filter((line) => !line.startsWith("//"))
      .filter((line) => line !== "}");

    const allowed = /^export function whatsAppWebAdapterProgram\(adapterVersion\) \{$/;
    const offenders = topLevel.filter((line) => !allowed.test(line));
    expect(offenders).toEqual([]);
  });
});

/**
 * The send path, against the module shapes the LIVE WhatsApp Web build
 * actually exposes (captured 2026-09-02 on a paired Chrome).
 *
 * `sendTextMsgToChat` resolves to `{ messageSendResult, t, count }`. It has
 * no `id` in any form, so deriving the message id from that acknowledgment
 * reported every successful send as a failure — the message went out, the op
 * returned an error, and a caller that retries on error sent it twice.
 */
describe("whatsAppWebAdapterProgram send_message", () => {
  const wid = (serialized: string) => ({
    _serialized: serialized,
    toString: () => serialized,
  });
  /**
   * A WhatsApp message id, in the shape the page really produces: the raw id
   * lives on `.id`, and `_serialized` is the fully qualified form. `rawId`
   * reads the raw half, so a fixture carrying only `_serialized` would fail
   * for a reason the production object never hits.
   */
  const msgId = (raw: string) => ({
    fromMe: true,
    remote: wid("447000000000@c.us"),
    id: raw,
    _serialized: `true_447000000000@c.us_${raw}`,
  });

  function installAdapter(
    sendModule: Record<string, unknown>,
    extraChats: Record<string, unknown>[] = [],
  ) {
    const chat = { id: wid("447000000000@c.us") };
    const modules: Record<string, unknown> = {
      WAWebCollections: {
        Chat: { _models: [chat, ...extraChats] },
        Msg: { _models: [] },
      },
      WAWebUserPrefsMeUser: {
        getMaybeMePnUser: () => wid("447000000000@c.us"),
      },
      WAWebSendTextMsgChatAction: sendModule,
    };
    const globals: Record<string, any> = {};
    const page = {
      globalThis: globals,
      document: { querySelector: () => null, querySelectorAll: () => [] },
      window: { require: (name: string) => modules[name] ?? null },
      location: { origin: "https://web.whatsapp.com" },
      setTimeout: (fn: () => void) => {
        fn();
        return 0;
      },
      clearTimeout: () => {},
    };
    const run = new Function(
      ...Object.keys(page),
      `"use strict";${WHATSAPP_ADAPTER_INSTALL};`,
    );
    run(...Object.values(page));
    return bindAccount(globals.__owlettoWhatsAppAdapterV1, "447000000000@c.us");
  }

  it.each([
    "resolve",
    "construct",
  ])("does not send if the account changes during %s", async (stage) => {
    let account = "447000000000@c.us";
    const sent: unknown[] = [];
    const chat = { id: { _serialized: account } };
    const modules: Record<string, any> = {
      WAWebUserPrefsMeUser: { getMaybeMePnUser: () => account },
      WAWebCollections: { Chat: { _models: [chat] }, Msg: { _models: [] } },
      WAWebSendTextMsgChatAction: {
        createTextMsgData: async () => {
          if (stage === "construct") account = "447000000001@c.us";
          return { id: msgId("SYNTHETIC") };
        },
        addAndSendTextMsg: (...args: unknown[]) => sent.push(args),
      },
    };
    const globals: Record<string, any> = {};
    new Function(
      "globalThis",
      "window",
      `${WHATSAPP_ADAPTER_INSTALL};`,
    )(globals, { require: (name: string) => modules[name] });
    const request = globals.__owlettoWhatsAppAdapterV1.invoke({
      op: "send_message",
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      account_id: account,
      input: { chat_jid: account, text: "private synthetic text" },
    });
    if (stage === "resolve") account = "447000000001@c.us";
    expect(await request).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });

  it("does not report a draft as saved after the account changes", async () => {
    let account = "15550000001@c.us";
    let calls = 0;
    const chat = { id: { _serialized: account } };
    const modules: Record<string, any> = {
      WAWebUserPrefsMeUser: { getMaybeMePnUser: () => account },
      WAWebCollections: { Chat: { _models: [chat] }, Msg: { _models: [] } },
      WAWebUpdateDraftMessageChatAction: {
        updateDraftMessageChat: async () => {
          calls++;
          account = "15550000002@c.us";
          throw new Error("uncertain provider result");
        },
      },
    };
    const globals: Record<string, any> = {};
    new Function(
      "globalThis",
      "window",
      `${WHATSAPP_ADAPTER_INSTALL};`,
    )(globals, { require: (name: string) => modules[name] });
    const result = await globals.__owlettoWhatsAppAdapterV1.invoke({
      op: "draft_message",
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      account_id: account,
      input: { chat_jid: account, text: "synthetic draft" },
    });
    expect(result.ok).toBe(false);
    expect(calls).toBe(1);
  });

  function installDraftAdapter(updateDraftMessageChat?: unknown) {
    const account = "15550000001@c.us";
    const chat: Record<string, any> = { id: { _serialized: account } };
    const modules: Record<string, any> = {
      WAWebUserPrefsMeUser: { getMaybeMePnUser: () => account },
      WAWebCollections: { Chat: { _models: [chat] }, Msg: { _models: [] } },
      ...(updateDraftMessageChat
        ? { WAWebUpdateDraftMessageChatAction: { updateDraftMessageChat } }
        : {}),
    };
    const globals: Record<string, any> = {};
    new Function(
      "globalThis",
      "window",
      `${WHATSAPP_ADAPTER_INSTALL};`,
    )(globals, { require: (name: string) => modules[name] });
    const draft = () =>
      globals.__owlettoWhatsAppAdapterV1.invoke({
        op: "draft_message",
        adapter_version: WHATSAPP_ADAPTER_VERSION,
        account_id: account,
        input: { chat_jid: account, text: "synthetic draft" },
      });
    return { chat, draft };
  }

  it("saves a draft on the chat through WhatsApp's own action", async () => {
    // The live build takes the chat's id, not its model, and keeps the draft
    // as `{ text, timestamp }` on `chat.draftMessage`.
    const calls: unknown[][] = [];
    const { chat, draft } = installDraftAdapter(
      async (id: unknown, value: unknown) => {
        calls.push([id, value]);
        chat.draftMessage = value;
      },
    );
    expect(await draft()).toMatchObject({
      ok: true,
      drafted: true,
      sent: false,
      draft: { text: "synthetic draft", timestamp: expect.any(Number) },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe(chat.id);
  });

  it("fails when WhatsApp does not keep the draft", async () => {
    const { draft } = installDraftAdapter(async () => {});
    expect(await draft()).toMatchObject({ ok: false });
  });

  it("refuses to draft in a build without the draft action", async () => {
    const { draft } = installDraftAdapter();
    expect(await draft()).toMatchObject({
      ok: false,
      error: { state: "capability_unavailable" },
    });
  });

  it("returns the id WhatsApp assigned, not one read off the ack", async () => {
    const sent: string[] = [];
    const adapter = installAdapter({
      createTextMsgData: (_chat: unknown, text: string) => ({
        id: msgId("3EB0PLANNEDID"),
        body: text,
      }),
      addAndSendTextMsg: (_chat: unknown, data: { id: { id: string } }) => {
        sent.push(data.id.id);
        return { messageSendResult: "OK", t: 1, count: 1 };
      },
      // Present, and shaped exactly as the live build shapes it.
      sendTextMsgToChat: () => ({ messageSendResult: "OK", t: 1, count: 1 }),
    });

    const result = await adapter.invoke({
      op: "send_message",
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      input: { self_chat: true, text: "hello" },
    });

    expect(result.ok).toBe(true);
    expect(result.message_id).toBe("3EB0PLANNEDID");
    // The message must actually have been dispatched under that same id.
    expect(sent).toEqual(["3EB0PLANNEDID"]);
  });

  it("refuses the read-only service-announcement chat instead of waiting on a send that never settles", async () => {
    const account = "447000000000@c.us";
    const sent: unknown[] = [];
    const modules: Record<string, any> = {
      WAWebUserPrefsMeUser: { getMaybeMePnUser: () => account },
      WAWebCollections: {
        Chat: { _models: [{ id: { _serialized: "0@c.us" } }] },
        Msg: { _models: [] },
      },
      WAWebSendTextMsgChatAction: {
        createTextMsgData: async () => ({ id: msgId("SYNTHETIC") }),
        addAndSendTextMsg: (...args: unknown[]) => {
          sent.push(args);
          return new Promise(() => {}); // WhatsApp never acks a send here.
        },
      },
    };
    const globals: Record<string, any> = {};
    new Function(
      "globalThis",
      "window",
      `${WHATSAPP_ADAPTER_INSTALL};`,
    )(globals, { require: (name: string) => modules[name] });
    const result = await globals.__owlettoWhatsAppAdapterV1.invoke({
      op: "send_message",
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      account_id: account,
      input: { chat_jid: "0@s.whatsapp.net", text: "synthetic reply" },
    });
    expect(result.ok).toBe(false);
    expect(result.error.state).toBe("invalid_request");
    expect(sent).toEqual([]);
  });

  it("names a chat the caller asked for that does not exist as not_found", async () => {
    const adapter = installAdapter({ addAndSendTextMsg: () => ({}) });
    const result = await adapter.invoke({
      op: "send_message",
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      input: { chat_name: "Synthetic Nobody", text: "hello" },
    });
    expect(result).toMatchObject({
      ok: false,
      error: { state: "not_found", reason: expect.stringContaining("chat not found") },
    });
  });

  it("finds a chat by the name the adapter reports for it", async () => {
    // A contact with no saved name is known only by their own display name.
    const adapter = installAdapter(
      {
        sendTextMsgToChat: (_chat: unknown, text: string) => ({
          id: msgId("3EB0PUSHNAME"),
          body: text,
        }),
      },
      [{ id: wid("447000000002@c.us"), contact: { pushname: "Synthetic Ana" } }],
    );
    const result = await adapter.invoke({
      op: "send_message",
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      input: { chat_name: "synthetic ana", text: "hello" },
    });
    expect(result.error).toBeUndefined();
    expect(result.message_id).toBe("3EB0PUSHNAME");
  });

  it("names the chats that contain a missing chat name", async () => {
    const adapter = installAdapter({ addAndSendTextMsg: () => ({}) }, [
      { id: wid("447000000003@c.us"), name: "Synthetic Ana Lima" },
      { id: wid("447000000004@c.us"), name: "Synthetic Bruno" },
    ]);
    const result = await adapter.invoke({
      op: "send_message",
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      input: { chat_name: "Synthetic Ana", text: "hello" },
    });
    expect(result.ok).toBe(false);
    expect(result.error.state).toBe("not_found");
    expect(result.error.reason).toContain(
      '"Synthetic Ana Lima" (447000000003@s.whatsapp.net)',
    );
    expect(result.error.reason).not.toContain("Synthetic Bruno");
  });

  it("still sends on a build that only offers the one-shot call", async () => {
    const adapter = installAdapter({
      sendTextMsgToChat: (_chat: unknown, text: string) => ({
        id: msgId("3EB0LEGACYID"),
        body: text,
      }),
    });
    const result = await adapter.invoke({
      op: "send_message",
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      input: { self_chat: true, text: "hello" },
    });
    expect(result.ok).toBe(true);
    expect(result.message_id).toBe("3EB0LEGACYID");
  });
});

describe("whatsAppWebAdapterProgram connection readiness", () => {
  function install(socketModules: Record<string, unknown>, pathname = "/") {
    let now = 1_000;
    const modules: Record<string, unknown> = {
      WAWebCollections: { Chat: { _models: [{}] }, Msg: { _models: [] } },
      WAWebUserPrefsMeUser: {
        getMaybeMePnUser: () => ({ _serialized: "self@c.us" }),
      },
      ...socketModules,
    };
    const globals: Record<string, any> = {};
    new Function(
      "globalThis",
      "window",
      "document",
      "Date",
      "location",
      `${WHATSAPP_ADAPTER_INSTALL};`,
    )(
      globals,
      { require: (name: string) => modules[name] ?? null },
      { querySelector: () => null },
      { now: () => now },
      { origin: "https://web.whatsapp.com", pathname },
    );
    const invoke = (op = "probe") =>
      globals.__owlettoWhatsAppAdapterV1.invoke({
        op,
        adapter_version: WHATSAPP_ADAPTER_VERSION,
      });
    return {
      invoke,
      settle: async () => {
        await invoke();
        now += 501;
        return invoke();
      },
    };
  }

  it("rejects a disconnected live stream even when the account is connected", async () => {
    const page = install({
      WAWebSocketModel: {
        Socket: {
          state: "CONNECTED",
          stream: "DISCONNECTED",
          hasSynced: true,
        },
      },
    });
    expect(await page.settle()).toMatchObject({
      ok: false,
      error: { state: "not_ready", reason: "stream_disconnected" },
    });
  });

  it("accepts a connected current socket after the stores settle", async () => {
    const page = install({
      WAWebSocketModel: {
        Socket: {
          state: "CONNECTED",
          stream: "CONNECTED",
          hasSynced: true,
        },
      },
    });
    expect(await page.settle()).toMatchObject({ ok: true });
  });

  /**
   * The platform chooses the source tab by evaluating the declared readiness
   * probe in each candidate page, so the probe must report the adapter's own
   * verdict -- including the settling window a freshly installed adapter
   * reports before its stores hold still -- not a second copy of its rules.
   */
  it("declares the adapter's readiness verdict as the platform readiness probe", async () => {
    const expression = new WhatsAppWebConnector().definition.browser?.readinessProbe?.expression;
    expect(expression).toBeString();
    let now = 1_000;
    let signedIn = true;
    const modules: Record<string, unknown> = {
      WAWebCollections: { Chat: { _models: [{}] }, Msg: { _models: [] } },
      WAWebUserPrefsMeUser: {
        getMaybeMePnUser: () => (signedIn ? { _serialized: "self@c.us" } : null),
      },
      WAWebSocketModel: {
        Socket: { state: "CONNECTED", stream: "CONNECTED", hasSynced: true },
      },
    };
    const globals: Record<string, any> = {};
    const probe = () => new Function(
      "globalThis",
      "window",
      "document",
      "Date",
      "location",
      `return ${expression};`,
    )(
      globals,
      { require: (name: string) => modules[name] ?? null },
      { querySelector: () => (signedIn ? null : {}) },
      { now: () => now },
      { origin: "https://web.whatsapp.com", pathname: "/" },
    );
    expect(await probe()).toEqual({ ready: false, state: "hydrating", reason: "stores_settling" });
    now += 501;
    expect(await probe()).toEqual({ ready: true, state: "ready" });
    signedIn = false;
    expect(await probe()).toEqual({ ready: false, state: "logged_out", reason: "qr_code_visible" });
  });

  // WhatsApp Web sends a signed-out visitor to /login/, a page that loads
  // neither the message stores nor, until "Continue to WhatsApp Web" is
  // pressed, a QR code.
  it("reports the sign-in page as signed out before any QR code or store loads", async () => {
    const page = install({ WAWebCollections: null }, "/login/");
    expect(await page.settle()).toMatchObject({
      ok: false,
      error: { state: "logged_out", reason: "login_page" },
    });
  });

  // On a phone the signed-out page loads the stores but shows no QR code.
  it("reports an unpaired page without a QR code as signed out, but only once WhatsApp says so", async () => {
    const signedOut = (state: string) =>
      install({
        WAWebUserPrefsMeUser: { getMaybeMePnUser: () => null },
        WAWebSocketModel: { Socket: { state, stream: "DISCONNECTED" } },
      }).settle();
    expect(await signedOut("UNPAIRED")).toMatchObject({
      ok: false,
      error: { state: "logged_out", reason: "device_unpaired" },
    });
    expect(await signedOut("UNLAUNCHED")).toMatchObject({
      ok: false,
      error: { state: "hydrating", reason: "authenticated_self_identity_unavailable" },
    });
  });

  it("keeps waiting for the stores on a page that is not the sign-in page", async () => {
    expect(await install({ WAWebCollections: null }).settle()).toMatchObject({
      ok: false,
      error: { state: "hydrating", reason: "collections_unavailable" },
    });
  });

  it("does not claim readiness when connection modules disappear", async () => {
    expect(await install({}).settle()).toMatchObject({
      ok: false,
      error: {
        state: "capability_unavailable",
        reason: "connection_state_unavailable",
      },
    });
  });

  it("retains readable legacy connection state", async () => {
    expect(
      await install({
        WAWebSocketState: { getSocketState: () => "CONNECTED" },
      }).settle(),
    ).toMatchObject({ ok: true });
  });

  it("rejects unsynced or unpaired current sockets", async () => {
    expect(
      await install({
        WAWebSocketModel: {
          Socket: {
            state: "CONNECTED",
            stream: "CONNECTED",
            hasSynced: false,
          },
        },
      }).settle(),
    ).toMatchObject({
      ok: false,
      error: { reason: "initial_sync_incomplete" },
    });
    expect(
      await install({
        WAWebSocketModel: {
          Socket: {
            state: "UNPAIRED",
            stream: "DISCONNECTED",
          },
        },
      }).settle(),
    ).toMatchObject({
      ok: false,
      error: { state: "not_ready", reason: "connection_unpaired" },
    });
  });
});

/**
 * Edit / revoke / react, against the LIVE build's shapes (2026-09-02).
 *
 * A theme runs through all three: the
 * adapter asked the page for something the page no longer has — a boolean
 * that became a function, a field that moved to another collection, an
 * argument in the wrong position — and then reported the resulting miss as
 * WhatsApp refusing. Every one of them turned a working operation into a
 * reported failure.
 */
describe("whatsAppWebAdapterProgram message actions", () => {
  function install(opts: {
    capability?: Record<string, unknown>;
    row?: Record<string, unknown>;
    onEdit?: (...args: unknown[]) => unknown;
    onReact?: (...args: unknown[]) => unknown;
  }) {
    const chat = { promises: {} as Record<string, unknown> };
    const message: any = {
      attributes: {
        id: { fromMe: true, id: "3EB0ACT", _serialized: "true_x@c.us_3EB0ACT" },
        body: "before",
        type: "chat",
        ...(opts.row ?? {}),
      },
    };
    const modules: Record<string, unknown> = {
      WAWebCollections: { Msg: { _models: [message] }, Chat: { _models: [] } },
      WAWebUserPrefsMeUser: { getMaybeMePnUser: () => "15550000001@c.us" },
      WAWebMsgActionCapability: opts.capability ?? {},
      WAWebSendMessageEditAction: {
        sendMessageEdit: (...args: unknown[]) => {
          message.attributes.body = args[1];
          message.attributes.isEdited = true;
          return opts.onEdit?.(...args);
        },
      },
      WAWebSendReactionMsgAction: {
        sendReactionToMsg: (...args: unknown[]) => {
          message.attributes.hasReaction = String(args[1] ?? "") !== "";
          return opts.onReact?.(...args);
        },
      },
      // Mirrors the live build: `WAWebChatSendMessages` resolves first and is
      // the one carrying `sendRevokeMsgs`.
      WAWebChatSendMessages: {
        // `sendRevokeMsgs(chat, { type, list }, clearMedia)`. It reads
        // `chat.promises` before anything else, so a list there throws.
        sendRevokeMsgs: (
          target: typeof chat,
          messages: { type: string; list: any[] },
          clearMedia: boolean,
        ) => {
          if (target.promises.sendRevokeMsgs) return;
          if (messages.type !== "message" || clearMedia !== true) return;
          for (const item of messages.list) item.attributes.isRevoked = true;
        },
      },
      WAWebFrontendMsgGetters: {
        getChat: (item: unknown) => (item === message ? chat : null),
      },
    };
    const globals: Record<string, any> = {};
    const page = {
      globalThis: globals,
      document: { querySelector: () => null, querySelectorAll: () => [] },
      window: { require: (n: string) => modules[n] ?? null },
      location: { origin: "https://web.whatsapp.com" },
      setTimeout: (fn: () => void) => {
        fn();
        return 0;
      },
      clearTimeout: () => {},
    };
    const run = new Function(
      ...Object.keys(page),
      `"use strict";${WHATSAPP_ADAPTER_INSTALL};`,
    );
    run(...Object.values(page));
    return { adapter: bindAccount(
        globals.__owlettoWhatsAppAdapterV1,
        "15550000001@c.us",
      ),
      message,
    };
  }

  const V = WHATSAPP_ADAPTER_VERSION;

  it("edits when the capability is a PREDICATE, not a boolean field", async () => {
    // The model carries no `canEdit`/`isEditable` on this build — the
    // predicates moved into WAWebMsgActionCapability as functions. Reading
    // the absent booleans refused every message.
    const { adapter } = install({
      capability: { canEditText: () => true },
    });
    const result = await adapter.invoke({
      op: "edit_message",
      adapter_version: V,
      input: { message_id: "3EB0ACT", text: "after" },
    });
    expect(result.ok).toBe(true);
    expect(result.edited).toBe(true);
  });

  it("passes the MESSAGE first to sendMessageEdit, not the chat", async () => {
    // `sendMessageEdit(msg, text, options)`. Handing it the chat made its own
    // internal canEditText(chat) fail and reject with "Cannot edit message",
    // which reads like the message was ineligible.
    const seen: unknown[] = [];
    const { adapter, message } = install({
      capability: { canEditText: () => true },
      onEdit: (...args: unknown[]) => {
        seen.push(...args);
      },
    });
    await adapter.invoke({
      op: "edit_message",
      adapter_version: V,
      input: { message_id: "3EB0ACT", text: "after" },
    });
    expect(seen[0]).toBe(message);
    expect(seen[1]).toBe("after");
  });

  it("still honours a legacy boolean build", async () => {
    const { adapter } = install({ row: { canEdit: true } });
    const result = await adapter.invoke({
      op: "edit_message",
      adapter_version: V,
      input: { message_id: "3EB0ACT", text: "after" },
    });
    expect(result.ok).toBe(true);
  });

  it("refuses an edit no predicate affirms", async () => {
    const { adapter } = install({ capability: { canEditText: () => false } });
    const result = await adapter.invoke({
      op: "edit_message",
      adapter_version: V,
      input: { message_id: "3EB0ACT", text: "after" },
    });
    expect(result.ok).toBe(false);
    expect(result.error.reason).toContain("editable");
  });

  it("never treats delete-for-me as permission to revoke", async () => {
    // `canDeleteMsg` is true for messages that cannot be revoked. Accepting
    // it would let revoke claim success having only removed the message
    // locally.
    const { adapter } = install({
      capability: { canDeleteMsg: () => true, canSenderRevokeMsg: () => false },
    });
    const result = await adapter.invoke({
      op: "revoke_message",
      adapter_version: V,
      input: { message_id: "3EB0ACT" },
    });
    expect(result.ok).toBe(false);
    expect(result.error.reason).toContain("revokable");
  });

  it("revokes through the message's chat", async () => {
    const { adapter, message } = install({
      capability: { canSenderRevokeMsg: () => true },
    });
    const result = await adapter.invoke({
      op: "revoke_message",
      adapter_version: V,
      input: { message_id: "3EB0ACT" },
    });
    expect(result).toMatchObject({
      ok: true,
      revoked: true,
      message_id: "3EB0ACT",
    });
    expect(message.attributes.isRevoked).toBe(true);
  });

  it("confirms a reaction through hasReaction when no list exists", async () => {
    // `row.reactions` is undefined on this build and the ReactionsCollection
    // stays empty, so waiting on a reaction LIST never became true and a
    // delivered reaction reported failure.
    const { adapter } = install({ capability: {} });
    const result = await adapter.invoke({
      op: "react_message",
      adapter_version: V,
      input: { message_id: "3EB0ACT", emoji: "🎉" },
    });
    expect(result.ok).toBe(true);
    expect(result.confirmed).toBe(true);
  });

  it("reports an unconfirmable removal honestly rather than failing it", async () => {
    // `hasReaction` does not clear on removal, so there is nothing to observe.
    // Succeed — but say the end state was not confirmed.
    const { adapter } = install({ capability: {}, row: { hasReaction: true } });
    const result = await adapter.invoke({
      op: "react_message",
      adapter_version: V,
      input: { message_id: "3EB0ACT", remove: true },
    });
    expect(result.ok).toBe(true);
    expect(result.removed).toBe(true);
    expect(result.confirmed).toBe(false);
  });
});

describe("whatsAppWebAdapterProgram mentions of the own account", () => {
  const wid = (serialized: string) => ({
    _serialized: serialized,
    toString: () => serialized,
  });
  const ME_PN = "447000000000@c.us";
  const ME_LID = "99000000000001@lid";
  const GROUP = "120363000000000001@g.us";
  const OTHER = "15550002222@c.us";

  /** One loaded group message, read back through the loaded-model search. */
  async function normalized(row: Record<string, unknown>) {
    const message = {
      attributes: {
        id: { fromMe: false, remote: wid(GROUP), id: "3EB0MENTION", participant: wid(OTHER) },
        author: wid(OTHER),
        body: "hey team",
        type: "chat",
        t: 1_700_000_000,
        ...row,
      },
    };
    const modules: Record<string, unknown> = {
      WAWebCollections: { Msg: { _models: [message] }, Chat: { _models: [] } },
      WAWebUserPrefsMeUser: {
        getMaybeMePnUser: () => wid(ME_PN),
        getMaybeMeLidUser: () => wid(ME_LID),
      },
    };
    const globals: Record<string, any> = {};
    const page = {
      globalThis: globals,
      document: { querySelector: () => null, querySelectorAll: () => [] },
      window: { require: (n: string) => modules[n] ?? null },
      location: { origin: "https://web.whatsapp.com" },
      setTimeout: (fn: () => void) => {
        fn();
        return 0;
      },
      clearTimeout: () => {},
    };
    const run = new Function(
      ...Object.keys(page),
      `"use strict";${WHATSAPP_ADAPTER_INSTALL};`,
    );
    run(...Object.values(page));
    const result = await globals.__owlettoWhatsAppAdapterV1.invoke({
      op: "search_messages",
      account_id: ME_PN,
      adapter_version: WHATSAPP_ADAPTER_VERSION,
      input: { query: "hey" },
    });
    expect(result.ok).toBe(true);
    expect(result.results).toHaveLength(1);
    return result.results[0];
  }

  it("flags a mention of the account's phone number", async () => {
    const row = await normalized({ mentionedJidList: [wid(OTHER), wid(ME_PN), wid(ME_PN)] });
    expect(row.mentions_me).toBe(true);
    expect(row.own_mention_jids).toEqual(["447000000000@s.whatsapp.net"]);
  });

  it("flags a mention of the account's lid", async () => {
    const row = await normalized({ mentionedJidList: [wid(ME_LID)] });
    expect(row.mentions_me).toBe(true);
    expect(row.own_mention_jids).toEqual([ME_LID]);
  });

  it("reports both verified identities once, preserving original message text", async () => {
    const row = await normalized({ body: "hey @447000000000 @99000000000001", mentionedJidList: [
      wid(ME_PN), wid(ME_LID), wid(ME_PN), wid(OTHER),
    ] });
    expect(row.body).toBe("hey @447000000000 @99000000000001");
    expect(row.own_mention_jids).toEqual(["447000000000@s.whatsapp.net", ME_LID]);
  });

  it("flags a reply quoting the account's own message", async () => {
    const quoted = await normalized({ quotedStanzaID: "3EB0BOTSAID", quotedParticipant: wid(ME_PN) });
    expect(quoted.quoted_id).toBe("3EB0BOTSAID");
    expect(quoted.mentions_me).toBe(true);
    expect(quoted.own_mention_jids).toEqual([]);
    expect((await normalized({ quotedStanzaID: "3EB0BOTSAID", quotedParticipant: wid(ME_LID) })).mentions_me)
      .toBe(true);
  });

  it("does not flag chatter that mentions or quotes someone else", async () => {
    const row = await normalized({ mentionedJidList: [wid(OTHER)] });
    expect(row.mentions_me).toBe(false);
    expect(row.own_mention_jids).toEqual([]);
    expect((await normalized({})).own_mention_jids).toEqual([]);
    expect((await normalized({
      mentionedJidList: [wid(OTHER)],
      quotedStanzaID: "3EB0OTHER",
      quotedParticipant: wid(OTHER),
    })).mentions_me).toBe(false);
  });
});

describe("whatsAppWebAdapterProgram version", () => {
  it("replaces the resident version 23 adapter and detaches its listeners", () => {
    let detached = 0;
    const resident = {
      version: 23,
      detach: () => { detached++; },
    };
    const globals = { __owlettoWhatsAppAdapterV1: resident };
    const install = new Function(
      "globalThis",
      `${WHATSAPP_ADAPTER_INSTALL};`
    );

    install(globals);
    expect(detached).toBe(1);
    expect(globals.__owlettoWhatsAppAdapterV1).not.toBe(resident);
    expect(globals.__owlettoWhatsAppAdapterV1.version).toBe(WHATSAPP_ADAPTER_VERSION);

    const installed = globals.__owlettoWhatsAppAdapterV1;
    install(globals);
    expect(globals.__owlettoWhatsAppAdapterV1).toBe(installed);
    expect(detached).toBe(1);
  });

  // Two changes to the program that each forgot (or both took the same) manual
  // version bump left open tabs running whichever program arrived first.
  it("replaces a resident adapter whenever the program text changes", () => {
    const edited = whatsAppWebAdapterProgram
      .toString()
      .replace("WhatsApp adapter was replaced;", "WhatsApp adapter was replaced (edited);");
    expect(edited).not.toBe(whatsAppWebAdapterProgram.toString());
    const globals: Record<string, any> = {};
    const install = (expression: string) => new Function("globalThis", expression)(globals);
    install(whatsAppAdapterInstall().expression);
    const resident = globals.__owlettoWhatsAppAdapterV1;
    install(whatsAppAdapterInstall(edited).expression);
    expect(globals.__owlettoWhatsAppAdapterV1).not.toBe(resident);
  });
});

describe("WhatsApp source observation", () => {
  function install(toPn?: (value: unknown) => unknown) {
    let account = "15550000001@c.us";
    const handlers = new Map<string, Set<(model: unknown) => void>>();
    const replies = new Set<(event: unknown) => void>();
    const posts: any[] = [];
    const postWaiters = new Map<number, () => void>();
    const collection = {
      _models: [],
      on: (kind: string, fn: (model: unknown) => void) => {
        if (!handlers.has(kind)) handlers.set(kind, new Set());
        handlers.get(kind)!.add(fn);
      },
      off: (kind: string, fn: (model: unknown) => void) => handlers.get(kind)?.delete(fn),
    };
    const globals: Record<string, any> = {};
    const window = {
      require: (name: string) => name === "WAWebCollections"
        ? { Msg: collection, Chat: { _models: [] }, Contact: { _models: [] } }
        : name === "WAWebUserPrefsMeUser"
            ? { getMaybeMePnUser: () => account }
            : name === "WAWebLidMigrationUtils" ? { toPn } : null,
      addEventListener: (_kind: string, fn: (event: unknown) => void) => replies.add(fn),
      removeEventListener: (_kind: string, fn: (event: unknown) => void) => replies.delete(fn),
      postMessage: (data: unknown) => {
        posts.push(data);
        for (const [count, resolve] of postWaiters) {
          if (posts.length < count) continue;
          postWaiters.delete(count);
          resolve();
        }
      },
    };
    new Function("globalThis", "window", "location", `${WHATSAPP_ADAPTER_INSTALL};`)(globals, window, { origin: "https://web.whatsapp.com" });
    const adapter = globals.__owlettoWhatsAppAdapterV1;
    return {
      posts, handlers,
      posted: (count: number) => posts.length >= count
        ? Promise.resolve()
        : new Promise<void>(resolve => postWaiters.set(count, resolve)),
      changeAccount: () => {
        account = "15550000002@c.us";
      },
      replace: () => {
        globals.__owlettoWhatsAppAdapterV1.version--;
    new Function("globalThis", "window", "location", `${WHATSAPP_ADAPTER_INSTALL};`)(globals, window, { origin: "https://web.whatsapp.com" });
      },
      publish: (batch: unknown) => adapter.invoke({ op: "publish_changes",
          account_id: "15550000001@c.us",
          adapter_version: WHATSAPP_ADAPTER_VERSION,
        bridge_id: "synthetic-feed", token: "synthetic-token", batch,
        }),
      listen: (token = "synthetic-token", extra = {}) => adapter.invoke({ op: "listen",
          account_id: "15550000001@c.us",
          adapter_version: WHATSAPP_ADAPTER_VERSION, bridge_id: "synthetic-feed", token, minimum_timestamp: 1000, ...extra,
        }),
      emit: (kind: string, body: string, t = 1100, remote = "15550000000@c.us",
      ) => {
        for (const fn of handlers.get(kind) ?? []) fn({ attributes: { id: { id: "synthetic-message", remote }, from: "15550000000@c.us", body, type: "chat", t } });
      },
      emitModel: (kind: string, model: unknown) => {
        for (const fn of handlers.get(kind) ?? []) fn(model);
      },
      reply: (data: unknown) => { for (const fn of replies) fn({ source: window, origin: "https://web.whatsapp.com", data }); },
    };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("refuses an initial listener for a different saved session account", async () => {
    const source = install();
    source.changeAccount();
    expect(
      await source.listen("reference-token", {
        account_id: "15550000001@c.us",
      }),
    ).toMatchObject({ ok: false });
    expect(source.handlers.get("add")?.size ?? 0).toBe(0);
  });

  it("fences a live reference when the account changes before normalization finishes", async () => {
    const source = install();
    await source.listen("reference-token", { account_id: "15550000001@c.us" });
    source.emit("add", "private message from another account");
    source.changeAccount();
    await settle();
    expect(source.posts.some((post) => post.record.source_error)).toBe(true);
    expect(source.posts.some((post) => post.record.events?.length)).toBe(false);
  });

  it("reports a recoverable source error before replacing an attached adapter", async () => {
    const source = install();
    await source.listen("reference-token", { account_id: "15550000001@c.us" });
    source.replace();
    expect(source.posts.some((post) => post.record.source_error)).toBe(true);
    expect(source.handlers.get("add")?.size).toBe(0);
  });

  it("refuses an acceptance receipt after the saved account changes", async () => {
    const source = install();
    await source.listen();
    const published = source.publish({
      id: "page",
      events: [],
      checkpoint: { previous: null, next: { after: 1 } },
    });
    await source.posted(1);
    const receipt = source.posts[0];
    source.changeAccount();
    source.reply({
      type: "lobu-feed-record:ack",
      token: receipt.token,
      sequence: receipt.sequence,
      ok: true,
    });
    expect(await published).toMatchObject({ ok: false });
    expect(source.posts.at(-1).record.source_error).toMatch(/account/i);
    const errorReceipt = source.posts.at(-1);
    const postCount = source.posts.length;
    source.reply({
      type: "lobu-feed-record:ack",
      token: errorReceipt.token,
      sequence: errorReceipt.sequence,
      ok: true,
    });
    expect(source.posts).toHaveLength(postCount);
  });

  it("rejects outstanding publication on replacement and keeps normal unsubscribe quiet", async () => {
    const source = install();
    await source.listen();
    const pending = source.publish({ id: "page", events: [] });
    await source.posted(1);
    source.replace();
    expect(await pending).toMatchObject({ ok: false });
    expect(source.posts.at(-1).record.source_error).toMatch(/replaced/i);
    const normal = install();
    await normal.listen();
    normal.reply({ type: "lobu-feed-record:stop", token: "synthetic-token" });
    expect(normal.posts).toEqual([]);
  });

  it("gives different placeholder transitions distinct durable buffer identities at the same row positions", async () => {
    const source = install();
    await source.listen();
    const first = source.publish({
      id: "same-position",
      events: [],
      checkpoint: { previous: null, next: { after: 2, unresolved: [1] } },
    });
    await source.posted(1);
    const firstPost = source.posts[0];
    const second = source.publish({
      id: "same-position",
      events: [{ id: "hydrated" }],
      checkpoint: { previous: null, next: { after: 2, unresolved: [] } },
    });
    await source.posted(2);
    const secondPost = source.posts[1];
    expect(secondPost.record.id).not.toBe(firstPost.record.id);
    for (const post of [firstPost, secondPost])
      source.reply({
        type: "lobu-feed-record:ack",
        token: post.token,
        sequence: post.sequence,
        ok: true,
      });
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
  });

  it("waits for durable browser acceptance before finishing a replay page", async () => {
    const source = install();
    await source.listen("synthetic-token");
    const batch = { id: "replay-1", events: [], checkpoint: { previous: null, next: { after: 1 } } };
    let completed = false;
    const published = source.publish(batch).then((result: unknown) => { completed = true; return result; });
    await source.posted(1);
    expect(completed).toBe(false);
    expect(source.posts[0].record).toEqual({
      ...batch,
      id: expect.stringMatching(/^replay:[a-f0-9]{64}$/),
    });
    source.reply({ type: "lobu-feed-record:ack", token: "wrong-token", sequence: source.posts[0].sequence, ok: true });
    await settle();
    expect(completed).toBe(false);
    source.reply({ type: "lobu-feed-record:ack", token: "synthetic-token", sequence: source.posts[0].sequence, ok: true });
    expect(await published).toEqual({ ok: true });
    await source.listen();
    expect(source.posts).toHaveLength(1);
  });

  it("surfaces a browser rejection so replay retries from the server cursor", async () => {
    const source = install();
    await source.listen("synthetic-token");
    const published = source.publish({ id: "rejected-page", events: [] });
    await source.posted(1);
    source.reply({ type: "lobu-feed-record:ack", token: "synthetic-token", sequence: source.posts[0].sequence, ok: false });
    expect(await published).toMatchObject({ ok: false });
  });

  it.each([
    { chat_filter: "individual", minimum_timestamp: 1000 },
    { chat_filter: "group", minimum_timestamp: 1200 },
  ])("discards unaccepted references when the listener scope changes: %j", async (scope) => {
    const source = install();
    await source.listen("old-token", { chat_filter: "group", minimum_timestamp: 1000 });
    source.emit("add", "private group message", 1100, "synthetic-group@g.us");
    await settle();
    expect(source.posts).toHaveLength(1);

    await source.listen("new-token", { ...scope });
    expect(source.posts).toHaveLength(1);
  });

  it("retries unaccepted references when reconnecting within the same scope", async () => {
    const source = install();
    const scope = { chat_filter: "group", minimum_timestamp: 1000 };
    await source.listen("old-token", scope);
    source.emit("add", "private group message", 1100, "synthetic-group@g.us");
    await settle();
    await source.listen("new-token", scope);
    expect(source.posts).toHaveLength(2);
    expect(source.posts[1]).toEqual({ ...source.posts[0], token: "new-token" });
  });

  it("observes new-message references without reading or exporting the body", async () => {
    const source = install();
    await source.listen("reference-token");
    const attributes = { id: { id: "synthetic-message", remote: "15550000000@c.us" }, type: "chat", t: 1100,
      get body(): string { throw new Error("The observer must not read content"); } };
    source.emitModel("add", { attributes });
    await settle();
    expect(source.posts.map((post) => post.record)).toEqual([{ id: "synthetic-message", events: [{ id: "synthetic-message", event_type: "message.created", resource_ref: "synthetic-message", resource_type: "message", occurred_at: new Date(1100 * 1000).toISOString(),
          },
        ],
      },
    ]);
    source.emitModel("change", { attributes });
    await settle();
    expect(source.posts).toHaveLength(1);
  });

  it("observes placeholder hydration while excluding changes to pre-subscription history", async () => {
    const source = install();
    await source.listen("reference-token", { minimum_timestamp: 1000 });
    source.emit("add", "placeholder", 0);
    source.emit("change", "old edit", 900);
    await settle();
    expect(source.posts).toHaveLength(0);
    source.emit("change", "hydrated private body", 1100);
    await settle();
    expect(source.posts.map((post) => post.record)).toEqual([{ id: "synthetic-message", events: [{ id: "synthetic-message", event_type: "message.created", resource_ref: "synthetic-message", resource_type: "message", occurred_at: new Date(1100 * 1000).toISOString(),
          },
        ],
      },
    ]);
  });

  it("ignores historical hydration and changes to pre-subscription messages", async () => {
    const source = install();
    await source.listen();
    source.emit("add", "historical", 900);
    await settle();
    expect(source.posts).toHaveLength(0);
    source.emit("change", "edited history", 900);
    await settle();
    expect(source.posts).toHaveLength(0);
  });

  it("reattaches once, retries unaccepted records, and stops on revocation", async () => {
    const source = install();
    await source.listen();
    source.emit("add", "new message");
    await settle();
    await source.listen("replacement-token");
    expect(source.handlers.get("add")?.size).toBe(1);
    expect(source.posts).toHaveLength(2);
    expect(source.posts[1].token).toBe("replacement-token");
    source.reply({ type: "lobu-feed-record:ack", token: "replacement-token", sequence: source.posts[1].sequence, ok: true });
    await source.listen("third-token");
    expect(source.posts).toHaveLength(2);
    source.reply({ type: "lobu-feed-record:stop", token: "third-token" });
    source.emit("change", "after stop");
    await settle();
    expect(source.posts).toHaveLength(2);
  });

  it("emits a source-error record when reading a reference or its bounded buffer fails", async () => {
    const reference = install();
    await reference.listen();
    reference.emitModel("change", {
      get attributes() { throw new Error("synthetic reference failure"); },
    });
    await settle();
    expect(reference.posts[0]?.record).toEqual({
      id: "whatsapp-web:source-observation-error",
      source_error: "WhatsApp source observation failed; recovery is required",
    });
    expect(await reference.listen("replacement-token")).toEqual({ ok: true, listening: true });
    expect(reference.posts[1]?.token).toBe("replacement-token");
    expect(reference.posts[1]?.record).toEqual(reference.posts[0]?.record);
    expect(reference.handlers.get("add")?.size).toBe(1);
    expect(reference.handlers.get("change")?.size).toBe(1);
    reference.emit("add", "healthy after rebind");
    await settle();
    expect(reference.posts.at(-1)?.record.id).toBe("synthetic-message");

    // Unacknowledged references are bounded by count; one past the limit
    // fails the listener rather than growing the page buffer without end.
    const overflow = install();
    await overflow.listen();
    for (let index = 0; index <= 10_000; index++) {
      overflow.emitModel("add", { attributes: {
        id: { id: `synthetic-${index}`, remote: "15550000000@c.us" }, type: "chat", t: 1100,
      } });
    }
    await settle();
    expect(overflow.posts.at(-1)?.record).toEqual({
      id: "whatsapp-web:source-observation-error",
      source_error: "WhatsApp page observation buffer overflowed; recovery is required",
    });
  });

});
