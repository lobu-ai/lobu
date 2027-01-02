import { beforeAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { stageInPage } from "./browser-draft-harness";
import { connectorSdkMock } from "./connector-sdk.mock";

mock.module("@lobu/connector-sdk", connectorSdkMock);
let RedditConnector: typeof import("../reddit").default;
beforeAll(async () => {
  RedditConnector = (await import("../reddit")).default;
});

const threadUrl = "https://www.reddit.com/r/synthetic/comments/abc123/a_thread/";
const replyUrl =
  "https://www.reddit.com/r/synthetic/comments/abc123/comment/def456/";

const box = (attributes: string, text = "") => `
  <comment-composer-host post-id="t3_abc123" ${attributes}>
    <div data-testid="trigger-button" tabindex="0"></div>
    <faceplate-form hidden>
      <shreddit-composer><div contenteditable="true" tabindex="0"><p>${text}</p></div></shreddit-composer>
      <button type="submit">Comment</button>
    </faceplate-form>
  </comment-composer-host>`;

/**
 * A Reddit thread behind a page activation, opened from the side panel: the
 * page is not focused, so Chrome delivers no focus events and only the box's own
 * focus() opens it. A reply box opens on click; a paste adds a paragraph per line.
 */
function thread(html: string) {
  const dom = new JSDOM(html, {
    url: threadUrl,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  const clicks: string[] = [];
  window.HTMLElement.prototype.getClientRects = function () {
    return (this.closest("[hidden]") ? [] : [{}]) as any;
  };
  window.HTMLElement.prototype.scrollIntoView = () => {};
  // Background-tab timers: at most one a second, on a clock that keeps up.
  let now = 0;
  let returnsAt = 0;
  let onReturn = () => {};
  window.performance.now = () => now;
  Object.defineProperty(document, "hidden", { get: () => now < returnsAt });
  window.setTimeout = ((fn: () => void, ms: number) => {
    const wasHidden = document.hidden;
    now += Math.max(ms, 1000);
    if (wasHidden && !document.hidden) onReturn();
    queueMicrotask(fn);
    return 1;
  }) as any;
  window.eval(`
    globalThis.DataTransfer = class { setData(_, v) { this.v = v } getData() { return this.v } };
    globalThis.ClipboardEvent = class extends Event {
      constructor(type, init) { super(type, init); this.clipboardData = init.clipboardData }
    };`);
  document.addEventListener("click", (event: Event) => {
    const target = event.target as HTMLElement;
    clicks.push(target.dataset.testid ?? target.textContent ?? "");
    if (target.textContent !== "Reply") return;
    const row = target.closest("shreddit-comment-action-row")!;
    row.insertAdjacentHTML("beforeend", box('parent-id="t1_def456"'));
    row.querySelector("faceplate-form")!.removeAttribute("hidden");
  });
  const focus = window.HTMLElement.prototype.focus;
  window.HTMLElement.prototype.focus = function () {
    if (this.localName === "comment-composer-host")
      this.querySelector("faceplate-form")!.removeAttribute("hidden");
    else focus.call(this);
  };
  document.addEventListener("paste", (event: any) => {
    event.target.innerHTML = event.clipboardData
      .getData("text/plain")
      .split("\n")
      .map((line: string) => `<p>${line}</p>`)
      .join("");
  });
  const visited: any[] = [];
  const browser: any = {
    dispatch: async (key: string, input: any) => {
      if (key === "navigate") {
        visited.push(input);
        return { tab_id: 7, current_url: input.url };
      }
      if (key !== "evaluate") throw new Error(`unexpected ${key}`);
      return { value: await window.eval(input.expression) };
    },
  };
  const prepare = (input: Record<string, unknown>) =>
    new RedditConnector().execute({
      actionKey: "prepare_comment",
      input,
      browser,
    } as any);
  const lines = (selector: string) =>
    [...document.querySelectorAll(`${selector} [contenteditable] > *`)].map(
      (line) => line.textContent
    );
  /** The user is on another tab until `ms`; Reddit then loads the rest. */
  const inBackgroundUntil = (ms: number, load: () => void) => {
    returnsAt = ms;
    onReturn = load;
  };
  return {
    document,
    clicks,
    visited,
    prepare,
    lines,
    elapsed: () => now,
    inBackgroundUntil,
  };
}

const comment = `<shreddit-comment thingid="t1_def456">
  <shreddit-comment-action-row comment-id="t1_def456"><span slot="comment-reply"><button>Reply</button></span></shreddit-comment-action-row>
</shreddit-comment>`;

test("fills the thread's comment box, keeps line breaks and never submits", async () => {
  const page = thread(box("") + comment);
  const body = "First point\n\nSecond point";
  expect(
    await page.prepare({ url: threadUrl, body, reason: "Asked for this" })
  ).toMatchObject({
    success: true,
    output: { prepared: true, submitted: false, tab_id: 7, staged_text: body },
  });
  expect(page.visited).toMatchObject([
    { url: threadUrl, require_page_activation: true },
  ]);
  expect(page.lines("comment-composer-host")).toEqual([
    "First point",
    "",
    "Second point",
  ]);
  expect(page.clicks).toEqual([]);
  expect(
    page.document.getElementById("lobu-handoff-banner")?.textContent
  ).toContain("Asked for this");
});

test("a comment link fills that comment's reply box, not the thread's", async () => {
  const page = thread(box("") + comment);
  expect(
    await page.prepare({ url: replyUrl, body: "Thanks" })
  ).toMatchObject({ success: true });
  expect(page.lines('[parent-id="t1_def456"]')).toEqual(["Thanks"]);
  expect(page.lines("comment-composer-host:not([parent-id])")).toEqual([""]);
  expect(page.clicks).toEqual(["Reply"]);
});

test("a reply waits for the user to return to its tab", async () => {
  const actionRow = "shreddit-comment-action-row";
  const background = (returnsAt: number) => {
    const page = thread(box("") + comment);
    const row = page.document.querySelector(actionRow)!;
    const parent = row.parentElement!;
    row.remove();
    page.inBackgroundUntil(returnsAt, () => parent.append(row));
    return page;
  };
  const page = background(30_000);
  expect(await page.prepare({ url: replyUrl, body: "Thanks" })).toMatchObject({
    success: true,
  });
  expect(page.lines('[parent-id="t1_def456"]')).toEqual(["Thanks"]);

  const away = background(600_000);
  await expect(away.prepare({ url: replyUrl, body: "Thanks" })).rejects.toThrow(
    "in front"
  );
  expect(away.elapsed()).toBeLessThan(80_000);
});

test("text already in the box is left alone", async () => {
  const page = thread(box("", "My own words"));
  await expect(
    page.prepare({ url: threadUrl, body: "A draft" })
  ).rejects.toThrow("already has text");
  expect(page.lines("comment-composer-host")).toEqual(["My own words"]);
  // The draft is still on the page, for the user to copy.
  expect(
    page.document.getElementById("lobu-handoff-banner")?.textContent
  ).toContain("A draft");
});

test("a box that never opens is given up on within a minute, with the draft shown", async () => {
  const page = thread(box(""));
  page.document.querySelector<HTMLElement>("comment-composer-host")!.focus =
    () => {};
  await expect(
    page.prepare({ url: threadUrl, body: "A draft" })
  ).rejects.toThrow("did not open");
  expect(page.elapsed()).toBeLessThan(60_000);
  expect(
    page.document.getElementById("lobu-handoff-banner")?.textContent
  ).toContain("A draft");
});

/** Reddit's phone layout: a plain box that ignores a paste, text in `value`. */
function addPhoneBox({ document }: ReturnType<typeof thread>) {
  const phoneBox: any = document.createElement("shreddit-simple-composer");
  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "true");
  phoneBox.attachShadow({ mode: "open" }).append(editor);
  Object.defineProperty(phoneBox, "value", {
    configurable: true,
    get: () => editor.textContent,
  });
  document.execCommand = ((_c: string, _s: boolean, text: string) => {
    editor.textContent += text;
    return true;
  }) as any;
  document.querySelector("comment-composer-host")!.append(phoneBox);
  return { phoneBox, editor };
}

test("the browser bundle fills only the named reply, even with focus on the post", async () => {
  const page = thread(
    '<comment-composer-host post-id="t3_abc123" parent-id="t1_def456"></comment-composer-host>' +
      '<comment-composer-host post-id="t3_abc123"><textarea></textarea></comment-composer-host>'
  );
  const { document } = page;
  document.defaultView!.history.replaceState({}, "", replyUrl);
  const { editor } = addPhoneBox(page);
  const post = document.querySelector("textarea")!;
  post.focus();
  const draft = {
    connector_key: "reddit", operation_key: "prepare_comment",
    url: replyUrl, reply: "A reply", input: { url: replyUrl, body: "A reply" },
  };
  try {
    for (const changed of [
      { operation_key: "unknown" }, { reply: "Changed" }, { url: threadUrl },
      { input: { ...draft.input, url: threadUrl } },
    ]) {
      await expect(stageInPage(document, { ...draft, ...changed })).rejects.toThrow();
    }
    expect(editor.textContent).toBe("");
    await stageInPage(document, draft);
    expect(editor.textContent).toBe(draft.reply);
    editor.textContent = "My edit";
    await expect(stageInPage(document, draft)).rejects.toThrow();
    expect(editor.textContent).toBe("My edit");
    expect(post.value).toBe("");
    expect(page.clicks).toEqual([]);
  } finally {
    document.defaultView!.close();
  }
});

test("fills the plain box of Reddit's phone layout, which ignores a paste", async () => {
  const page = thread(
    `<main><shreddit-async-loader><comment-composer-host post-id="t3_abc123"></comment-composer-host></shreddit-async-loader></main>`
  );
  const { phoneBox, editor } = addPhoneBox(page);
  const body = "First point\n\nSecond point";
  const filled = { success: true, output: { submitted: false, staged_text: body } };
  expect(await page.prepare({ url: threadUrl, body })).toMatchObject(filled);
  expect(phoneBox.value).toBe(body);
  // The note sits right above the box, not at the end of the page.
  expect(
    page.document.getElementById("lobu-handoff-banner")?.nextElementSibling
      ?.localName
  ).toBe("shreddit-async-loader");
  // The same draft again changes nothing; other text in the box is left alone.
  expect(await page.prepare({ url: threadUrl, body })).toMatchObject(filled);
  editor.textContent = "The user's own words";
  await expect(page.prepare({ url: threadUrl, body })).rejects.toThrow(
    "already has text"
  );
  expect(phoneBox.value).toBe("The user's own words");
  expect(page.clicks).toEqual([]);
});

// A Safari extension runs beside the page's own code: it sees Reddit's elements,
// but not the focus() and `value` that Reddit defines on them.
test("a Safari extension opens and fills the phone box through its elements alone", async () => {
  const page = thread(
    `<comment-composer-host post-id="t3_abc123">
      <faceplate-textarea-input data-testid="trigger-button"></faceplate-textarea-input>
      <faceplate-form hidden></faceplate-form>
    </comment-composer-host>`
  );
  const { document } = page;
  const { phoneBox, editor } = addPhoneBox(page);
  const host = document.querySelector<HTMLElement>("comment-composer-host")!;
  host.focus = () => {};
  delete phoneBox.value;
  Object.defineProperty(editor, "innerText", { get: () => editor.textContent });
  const form = document.querySelector("faceplate-form")!;
  form.append(phoneBox);
  editor.getClientRects = () => (form.hasAttribute("hidden") ? [] : [{}]) as any;
  const field = document.createElement("textarea");
  document
    .querySelector("faceplate-textarea-input")!
    .attachShadow({ mode: "open" })
    .append(field);
  field.addEventListener("focus", () => form.removeAttribute("hidden"));
  const body = "First point\n\nSecond point";
  try {
    await stageInPage(document, {
      connector_key: "reddit",
      operation_key: "prepare_comment",
      url: threadUrl,
      reply: body,
      input: { url: threadUrl, body },
    });
    expect(editor.textContent).toBe(body);
    expect(field.value).toBe("");
    expect(page.clicks).toEqual([]);
  } finally {
    document.defaultView!.close();
  }
});

test("with both boxes on the page, fills the one that is showing", async () => {
  const body = "First point\n\nSecond point";
  const filled = { output: { staged_text: body } };

  const phone = thread(box(""));
  const shown = addPhoneBox(phone);
  expect(await phone.prepare({ url: threadUrl, body })).toMatchObject(filled);
  expect(shown.phoneBox.value).toBe(body);
  expect(phone.lines("shreddit-composer")).toEqual([""]);

  const full = thread(box(""));
  const hidden = addPhoneBox(full);
  hidden.phoneBox.setAttribute("hidden", "");
  hidden.editor.getClientRects = () => [] as any;
  expect(await full.prepare({ url: threadUrl, body })).toMatchObject(filled);
  expect(hidden.phoneBox.value).toBe("");
  expect(full.lines("shreddit-composer")).toEqual([
    "First point",
    "",
    "Second point",
  ]);
});

test("a thread with no comment box, or a missing comment, is reported", async () => {
  await expect(
    thread("<main></main>").prepare({ url: threadUrl, body: "A draft" })
  ).rejects.toThrow("locked");
  const page = thread(box(""));
  await expect(
    page.prepare({ url: replyUrl, body: "A draft" })
  ).rejects.toThrow("deleted");
  expect(page.clicks).toEqual([]);
});

test("a link the opened page could not match is refused before any browser step", async () => {
  for (const url of [
    "https://old.reddit.com/r/synthetic/comments/abc123/a_thread/",
    "https://www.reddit.com.example.com/r/synthetic/comments/abc123/a_thread/",
    `${threadUrl}?utm_source=share`,
    "https://www.reddit.com/r/synthetic/",
    "https://www.reddit.com/message/comments/abc123/",
    "abc123",
  ]) {
    const page = thread(box(""));
    expect(await page.prepare({ url, body: "A draft" })).toMatchObject({
      success: false,
      error_code: "VALIDATION",
    });
    expect(page.visited).toEqual([]);
  }
});
