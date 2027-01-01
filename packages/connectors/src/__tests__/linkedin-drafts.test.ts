import { describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { stageInPage } from "./browser-draft-harness";
import { connectorSdkMock } from "./connector-sdk.mock";
import { inertScriptArgument } from "../inert-script-argument";

mock.module("@lobu/connector-sdk", connectorSdkMock);
const { linkedInDraftUrl } = await import("../linkedin-draft-program");
const { prepareLinkedInDraft } = await import("../linkedin-drafts");
const threadUrl = "https://www.linkedin.com/messaging/thread/synthetic-thread/";

/**
 * A LinkedIn page behind a page activation: navigate hands back the user's
 * tab and evaluate runs the operation's expression in that page.
 */
function draftPage(html: string, url = threadUrl, target = url) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  dom.window.HTMLElement.prototype.getClientRects = () =>
    [{ width: 100, height: 100 }] as any;
  const clicks: string[] = [];
  dom.window.document.addEventListener("click", (event: Event) =>
    clicks.push((event.target as HTMLElement).textContent ?? "")
  );
  dom.window.document.execCommand = (
    command: string,
    _show: boolean,
    text: string
  ) => {
    expect(command).toBe("insertText");
    dom.window.document.activeElement!.textContent = text ?? "";
    return true;
  };
  const calls: Array<{ key: string; input: any }> = [];
  const browser = {
    dispatch: async (key: string, input: any) => {
      calls.push({ key, input });
      if (key === "navigate") return { tab_id: 1 };
      if (key !== "evaluate") throw new Error(`unexpected ${key}`);
      try {
        return { value: await dom.window.eval(input.expression) };
      } catch (error) {
        // Like the host: a page throw fails the evaluate step.
        throw new Error(String(error));
      }
    },
  };
  return {
    dom,
    clicks,
    calls,
    fill: (kind: string, body: string) =>
      prepareLinkedInDraft({
        actionKey: kind,
        input:
          kind === "prepare_message"
            ? { conversation_url: target, body }
            : { body },
        browser,
      } as any).catch(thrown),
  };
}

const prepared = { success: true, output: { prepared: true, submitted: false } };
/** The page's own failure leaves the action as an error, so its code travels with it. */
const thrown = (error: Error) => ({ thrown: error.message });
const refused = (message: string) => ({
  thrown: expect.stringContaining(message),
});

// Current LinkedIn markup: the selected list item carries no thread href; only the
// open thread's header names the counterpart.
const conversation = (listName: string, threadName = listName) =>
  `<li class="msg-conversation-listitem"><div class="msg-conversation-listitem__link msg-conversations-container__convo-item-link--active"><img alt="${listName}"><h3 class="msg-conversation-listitem__participant-names">${listName}</h3></div></li><div class="msg-thread"><h2 class="msg-entity-lockup__entity-title">${threadName}</h2><form class="msg-form"><div tabindex="0" role="textbox" contenteditable="true"></div><button>Send</button></form></div>`;
const composer = conversation("Alex Example");

describe("LinkedIn human-submitted drafts", () => {
  test("browser arguments round-trip as data without escaping a script context", () => {
    const value = JSON.parse('{"__proto__":{"injected":true}}');
    value.body =
      '</script ><script>globalThis.injected = true</script >\u2028\u2029`"\\';
    const dom = new JSDOM(
      `<script>globalThis.input = ${inertScriptArgument(value)};</script>`,
      { runScripts: "outside-only" }
    );
    try {
      expect(dom.window.document.scripts).toHaveLength(1);
      dom.window.eval(dom.window.document.scripts[0].textContent ?? "");
      expect(dom.window.input.body).toBe(value.body);
      expect(Object.hasOwn(dom.window.input, "__proto__")).toBe(true);
      expect(dom.window.input.injected).toBeUndefined();
      expect(dom.window.injected).toBeUndefined();
    } finally {
      dom.window.close();
    }
  });

  test("the browser bundle preserves a message restored on focus", async () => {
    const { dom, clicks } = draftPage(composer);
    const { document } = dom.window;
    const editor = document.querySelector("[contenteditable]")!;
    editor.addEventListener("focus", () => { editor.textContent = "Saved"; }, { once: true });
    const draft = {
      connector_key: "linkedin", operation_key: "prepare_message",
      url: threadUrl, reply: "Hello", input: { conversation_url: threadUrl, body: "Hello" },
    };
    try {
      await expect(stageInPage(document, draft)).rejects.toThrow();
      expect(editor.textContent).toBe("Saved");
      editor.textContent = "";
      await stageInPage(document, draft);
      expect(editor.textContent).toBe("Hello");
      expect(clicks).toEqual([]);
    } finally {
      dom.window.close();
    }
  });

  test("fills an empty exact conversation without clicking Send", async () => {
    const { dom, fill, clicks, calls } = draftPage(composer);
    try {
      expect(await fill("prepare_message", "Hello\nAlex")).toMatchObject(
        prepared
      );
      expect(
        dom.window.document.querySelector('[contenteditable="true"]')
          ?.textContent
      ).toBe("Hello\nAlex");
      expect(clicks).toEqual([]);
      expect(calls.map((call) => call.key)).toEqual(["navigate", "evaluate"]);
    } finally {
      dom.window.close();
    }
  });
  test.each([
    {
      markup: "<p>Hello Alex,</p><p><br></p><p>Quick question.</p>",
      renderedText: "Hello Alex,\n\n\n\nQuick question.",
      body: "Hello Alex,\n\nQuick question.",
      prepares: true,
    },
    {
      markup: "Hello Alex,<div><br></div><div>Quick question.</div>",
      renderedText: "Hello Alex,\n\n\nQuick question.",
      body: "Hello Alex,\n\nQuick question.",
      prepares: true,
    },
    {
      markup: "<p>Hello Alex,&nbsp;&nbsp;</p><p>&nbsp; Quick question.</p>",
      renderedText: "Hello Alex,\u00a0\u00a0\n\n\u00a0 Quick question.",
      body: "Hello Alex,  \r\n  Quick question.",
      prepares: true,
    },
    {
      markup: "<p>Hello Alex,</p><p>Quick question.</p>",
      renderedText: "Hello Alex,\n\nQuick question.",
      body: "Hello Alex,\n\nQuick question.",
      prepares: false,
    },
  ])("checks the text represented by Chrome's multiline markup", async ({
    markup,
    renderedText,
    body,
    prepares,
  }) => {
    const { dom, fill, clicks } = draftPage(composer);
    dom.window.document.execCommand = () => {
      const editor = dom.window.document.activeElement!;
      editor.innerHTML = markup;
      Object.defineProperty(editor, "innerText", { value: renderedText });
      return true;
    };
    try {
      expect(await fill("prepare_message", body)).toMatchObject(
        prepares ? prepared : refused("The draft text could not be verified")
      );
      expect(clicks).toEqual([]);
    } finally {
      dom.window.close();
    }
  });
  test.each([
    { threads: ["target_200"], prepares: true },
    { threads: ["other_200"], prepares: false },
    { threads: ["target_200", "other_200"], prepares: false },
  ])("verifies a deep link without a selected inbox row: $threads", async ({
    threads,
    prepares,
  }) => {
    const url = `https://www.linkedin.com/messaging/thread/2-${btoa("target_200")}/`;
    const messages = threads
      .map(
        (thread) =>
          `<div class="msg-s-event-listitem" data-event-urn="urn:li:msg_message:(urn:li:fsd_profile:viewer,2-${btoa(`message_100&${thread}`)})"></div>`
      )
      .join("");
    const html = composer
      .replace("convo-item-link--active", "convo-item-link")
      .replace('<form class="msg-form">', `${messages}<form class="msg-form">`);
    const { dom, fill, clicks } = draftPage(html, url);
    try {
      expect(await fill("prepare_message", "Hello Alex")).toMatchObject(
        prepares
          ? prepared
          : refused("does not match the requested recipient")
      );
      expect(
        dom.window.document.querySelector('[contenteditable="true"]')
          ?.textContent
      ).toBe(prepares ? "Hello Alex" : "");
      expect(clicks).toEqual([]);
    } finally {
      dom.window.close();
    }
  });
  test.each([
    composer.replace(
      'contenteditable="true"></div>',
      'contenteditable="true">Existing draft</div>'
    ),
    composer + composer,
    conversation("Alex Example", "Sam Example"),
    composer.replace("convo-item-link--active", "convo-item-link"),
    composer.replace(
      "</form>",
      '<div class="msg-form__attachment">attachment</div></form>'
    ),
  ])("refuses existing drafts, ambiguity and attachments", async (html) => {
    const { dom, fill, clicks } = draftPage(html);
    try {
      expect(await fill("prepare_message", "Hello")).toMatchObject(refused(""));
      expect(clicks).toEqual([]);
    } finally {
      dom.window.close();
    }
  });
  test("refuses a conversation other than the requested thread", async () => {
    // The list and header carry no thread identity, so the exact URL is what
    // ties the draft to the requested conversation.
    const { dom, fill, clicks } = draftPage(
      composer,
      "https://www.linkedin.com/messaging/thread/other-thread/",
      threadUrl
    );
    try {
      expect(await fill("prepare_message", "Hello")).toMatchObject(
        refused("not the requested draft target")
      );
      expect(
        dom.window.document.querySelector('[contenteditable="true"]')
          ?.textContent
      ).toBe("");
      expect(clicks).toEqual([]);
    } finally {
      dom.window.close();
    }
  });
  // Current LinkedIn markup: "Start a post" is a div button that opens a native
  // <dialog> (no role attribute) holding a Tiptap editor with one <p> per line.
  const postComposer = (paragraphs: string) =>
    `<dialog open><div class="tiptap ProseMirror" contenteditable="true" role="textbox" translate="no">${paragraphs}</div><button>Post</button></dialog>`;
  const emptyEditor =
    '<p class="is-empty is-editor-empty"><br class="ProseMirror-trailingBreak"></p>';
  function postPage(restoredDraft = emptyEditor, openAlready = false) {
    const page = draftPage(
      `<div role="button" tabindex="0"><span>Start a post</span></div>${openAlready ? postComposer(restoredDraft) : ""}`,
      "https://www.linkedin.com/feed/foryou/"
    );
    const { document } = page.dom.window;
    document
      .querySelector('[role="button"]')!
      .addEventListener("click", () => {
        // Opening the composer routes the tab to /sharing/compose.
        page.dom.window.history.pushState({}, "", "/sharing/compose");
        document.body.insertAdjacentHTML(
          "beforeend",
          postComposer(restoredDraft)
        );
      });
    document.execCommand = (_command: string, _show: boolean, text: string) => {
      const lines = text.split("\n");
      const editor = document.activeElement!;
      editor.innerHTML = lines.map((line) => `<p>${line}</p>`).join("");
      Object.defineProperty(editor, "innerText", { value: lines.join("\n\n") });
      return true;
    };
    return page;
  }
  test("the browser bundle follows the post opener into its own composer", async () => {
    const { dom, clicks } = postPage();
    const { document } = dom.window;
    try {
      await stageInPage(document, {
        connector_key: "linkedin", operation_key: "prepare_post",
        url: document.URL, reply: "My post", input: { body: "My post" },
      });
      expect(document.querySelector("dialog .ProseMirror")?.textContent).toBe("My post");
      expect(clicks).toEqual(["Start a post"]);
    } finally {
      dom.window.close();
    }
  });
  test("post draft opens the composer dialog and fills Tiptap's paragraphs", async () => {
    const page = postPage();
    try {
      expect(await page.fill("prepare_post", "line one\nline two")).toMatchObject(
        prepared
      );
      expect(
        page.dom.window.document.querySelector("dialog .ProseMirror")?.innerHTML
      ).toBe("<p>line one</p><p>line two</p>");
      expect(page.clicks).toEqual(["Start a post"]);
    } finally {
      page.dom.window.close();
    }
  });
  test.each([
    {
      page: () => postPage(emptyEditor, true),
      error: "A composer is already open",
      clicks: [],
    },
    {
      page: () => postPage("<p>Saved draft</p>"),
      error: "The composer already contains a draft",
      clicks: ["Start a post"],
    },
  ])("post draft refuses an open or restored composer: $error", async ({
    page: open,
    error,
    clicks,
  }) => {
    const page = open();
    try {
      expect(await page.fill("prepare_post", "A draft post")).toMatchObject(
        refused(error)
      );
      expect(page.clicks).toEqual(clicks);
      expect(
        page.dom.window.document.querySelector("dialog .ProseMirror")?.textContent
      ).not.toContain("A draft post");
    } finally {
      page.dom.window.close();
    }
  });
  test("rejects off-site and generic message targets before browser dispatch", async () => {
    for (const url of [
      "https://evil.example/messaging/thread/a/",
      "https://www.linkedin.com/messaging/",
      `${threadUrl}?different=1`,
    ]) {
      expect(() =>
        linkedInDraftUrl("prepare_message", { conversation_url: url })
      ).toThrow();
      await expect(
        prepareLinkedInDraft({
          actionKey: "prepare_message",
          input: { conversation_url: url, body: "Hello" },
          browser: {
            dispatch: () => {
              throw new Error("must not dispatch");
            },
          },
        } as any)
      ).rejects.toThrow("conversation_url must be");
    }
  });
  test("production action requires page activation and verifies the draft result", async () => {
    const calls: Array<{ key: string; input: any }> = [];
    const result = await prepareLinkedInDraft({
      actionKey: "prepare_message",
      input: { conversation_url: threadUrl, body: "Hello" },
      browser: {
        dispatch: async (key: string, input: any) => {
          calls.push({ key, input });
          return key === "navigate"
            ? { tab_id: 1 }
            : { value: { prepared: true, submitted: false } };
        },
      },
    } as any);
    expect(result.success).toBe(true);
    expect(calls[0]).toMatchObject({
      key: "navigate",
      input: { url: threadUrl, require_page_activation: true },
    });
    expect(calls.map((call) => call.key)).toEqual(["navigate", "evaluate"]);
  });
  test.each([
    { value: { prepared: true, submitted: true } },
    { value: { prepared: false, submitted: false } },
    {},
  ])("a page result that is not a prepared, unsubmitted draft fails: %j", async (evaluation) => {
    await expect(
      prepareLinkedInDraft({
        actionKey: "prepare_post",
        input: { body: "Hello" },
        browser: {
          dispatch: async (key: string) =>
            key === "navigate" ? { tab_id: 1 } : evaluation,
        },
      } as any)
    ).rejects.toThrow("Draft could not be verified");
  });
});
