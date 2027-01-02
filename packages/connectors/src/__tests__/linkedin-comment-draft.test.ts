import { beforeAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { stageInPage } from "./browser-draft-harness";
import { connectorSdkMock } from "./connector-sdk.mock";

mock.module("@lobu/connector-sdk", connectorSdkMock);
let prepareLinkedInComment: typeof import("../linkedin").prepareLinkedInComment;
beforeAll(async () => {
  ({ prepareLinkedInComment } = await import("../linkedin"));
});

const postUrl = "https://www.linkedin.com/feed/update/urn:li:activity:123456789/";

/**
 * A LinkedIn post page behind a page activation: navigate hands back the
 * user's tab and evaluate runs the operation's expression in that page.
 */
function commentPage(html: string) {
  const dom = new JSDOM(html, { url: postUrl, runScripts: "outside-only" });
  dom.window.HTMLElement.prototype.getBoundingClientRect = () =>
    ({ width: 100, height: 40 }) as any;
  let now = 0;
  let loadsAt = Infinity;
  let load = () => {};
  dom.window.performance.now = () => now;
  dom.window.setTimeout = ((fn: () => void, ms: number) => {
    now += ms;
    if (now >= loadsAt) {
      loadsAt = Infinity;
      load();
    }
    fn();
    return 1;
  }) as any;
  const commands: string[] = [];
  const clicks: string[] = [];
  dom.window.document.addEventListener("click", (event: Event) =>
    clicks.push((event.target as HTMLElement).textContent ?? "")
  );
  dom.window.document.execCommand = (
    command: string,
    _ui: boolean,
    text?: string
  ) => {
    commands.push(command);
    if (command === "insertText")
      dom.window.document.activeElement!.textContent = text ?? "";
    return true;
  };
  const browser: any = {
    dispatch: async (key: string, input: any) => {
      if (key === "navigate") return { tab_id: 1, current_url: postUrl };
      if (key !== "evaluate") return {};
      try {
        return { value: await dom.window.eval(input.expression) };
      } catch (error) {
        // Like the host: a page throw fails the evaluate step.
        throw new Error(String(error));
      }
    },
  };
  const prepare = (body: string) =>
    prepareLinkedInComment(browser, { postUrl, body, banner: false });
  /** LinkedIn shows the rest of the page once `ms` have passed. */
  const loadsAfter = (ms: number, run: () => void) => {
    loadsAt = ms;
    load = run;
  };
  return { dom, commands, clicks, prepare, loadsAfter };
}

test("the browser bundle targets the canonical post and leaves Post alone", async () => {
  const { dom, clicks } = commentPage(
    '<div tabindex="0" role="textbox" contenteditable="true"></div><button>Post</button>'
  );
  const { document } = dom.window;
  try {
    await stageInPage(document, {
      connector_key: "linkedin", operation_key: "prepare_comment",
      url: postUrl, reply: "A comment", input: { activity_id: "123456789", body: "A comment" },
    });
    expect(document.querySelector("[contenteditable]")?.textContent).toBe("A comment");
    expect(clicks).toEqual([]);
  } finally {
    dom.window.close();
  }
});

test("the browser bundle explains a post that takes no comments from this user", async () => {
  // LinkedIn keeps the Comment button when only the author's connections may comment.
  const { dom } = commentPage('<button aria-label="Comment">1</button>');
  try {
    await expect(
      stageInPage(dom.window.document, {
        connector_key: "linkedin", operation_key: "prepare_comment",
        url: postUrl, reply: "A comment", input: { activity_id: "123456789", body: "A comment" },
      })
    ).rejects.toThrow("can you comment on it?");
  } finally {
    dom.window.close();
  }
});

test("a queued comment never overwrites text the user already entered", async () => {
  const { dom, commands, prepare } = commentPage(
    '<div tabindex="0" role="textbox" contenteditable="true">My existing comment</div>'
  );
  const composer = dom.window.document.querySelector("[contenteditable]")!;
  try {
    await expect(prepare("An automated draft")).rejects.toThrow(
      "existing draft"
    );
    expect(composer.textContent).toBe("My existing comment");
    expect(commands).toEqual([]);
    // A retry of the same draft is already prepared and is not retyped.
    expect(await prepare("My existing comment")).toMatchObject({
      prepared: true,
    });
    expect(commands).toEqual([]);
  } finally {
    dom.window.close();
  }
});

test("opens the comment composer, fills it, and never clicks Post", async () => {
  const { dom, commands, clicks, prepare } = commentPage(
    '<button>Post</button><button aria-label="Comment">Comment</button>'
  );
  dom.window.document
    .querySelector('[aria-label="Comment"]')!
    .addEventListener("click", () => {
      dom.window.document.body.insertAdjacentHTML(
        "beforeend",
        '<div class="comments-comment-box"><div tabindex="0" role="textbox" contenteditable="true"></div><button>Post</button></div>'
      );
    });
  try {
    expect(await prepare("Great insight, thanks")).toMatchObject({
      prepared: true,
      method: "evaluate",
    });
    expect(
      dom.window.document.querySelector('[role="textbox"]')?.textContent
    ).toBe("Great insight, thanks");
    expect(clicks).toEqual(["Comment"]);
    expect(commands).toEqual(["insertText"]);
  } finally {
    dom.window.close();
  }
});

test.each([
  '<form><div contenteditable="true">An unsent comment</div><button>Comment</button></form>',
  "<textarea>An unsent comment</textarea><button>Comment</button>",
  '<form><input value="An unsent comment"><button>Comment</button></form>',
])("never clicks Comment while a box it cannot use is already open: %s", async (open) => {
  // LinkedIn labels the box's own submit button "Comment" too.
  const { dom, commands, clicks, prepare } = commentPage(open);
  try {
    await expect(prepare("Great insight, thanks")).rejects.toThrow();
    expect(clicks).toEqual([]);
    expect(commands).toEqual([]);
  } finally {
    dom.window.close();
  }
});

test("a comment that did not land as written is not reported staged", async () => {
  const { dom, prepare } = commentPage(
    '<div tabindex="0" role="textbox" contenteditable="true"></div>'
  );
  dom.window.document.execCommand = () => {
    dom.window.document.activeElement!.textContent = "Great ins";
    return true;
  };
  try {
    await expect(prepare("Great insight, thanks")).rejects.toThrow(
      "could not fill comment composer"
    );
  } finally {
    dom.window.close();
  }
});

test("existing draft refusal cannot fall through to a destructive accessibility fill", async () => {
  const calls: string[] = [];
  const browser: any = {
    dispatch: async (key: string) => {
      calls.push(key);
      if (key === "navigate") return { tab_id: 1 };
      if (key === "evaluate")
        return {
          value: { prepared: false, submitted: false, reason: "existing_draft" },
        };
      return {};
    },
  };
  await expect(
    prepareLinkedInComment(browser, { postUrl, body: "A draft" })
  ).rejects.toThrow("existing draft");
  expect(calls).not.toContain("type_ref");
  expect(calls).not.toContain("get_accessibility_tree");
});

test("an unavailable DOM check cannot fall back to overwriting an unread editor", async () => {
  const calls: string[] = [];
  const browser: any = {
    dispatch: async (key: string) => {
      calls.push(key);
      if (key === "navigate") return { tab_id: 1 };
      if (key === "evaluate") throw new Error("DOM evaluation unavailable");
      if (key === "get_accessibility_tree")
        return {
          document_epoch: 7,
          tree: [
            { ref_id: 3, role: "textbox", name: "Add a comment", tag: "div" },
          ],
        };
      return {};
    },
  };
  await expect(
    prepareLinkedInComment(browser, { postUrl, body: "A draft" })
  ).rejects.toThrow();
  expect(calls).not.toContain("type_ref");
});

test("waits for a slow post and never fills the messaging box beside it", async () => {
  const { dom, clicks, prepare, loadsAfter } = commentPage(
    '<div class="msg-form"><div id="dm" tabindex="0" role="textbox" contenteditable="true"></div></div><main></main>'
  );
  const { document } = dom.window;
  loadsAfter(9000, () => {
    document.querySelector("main")!.innerHTML = "<button>Comment</button>";
    document.querySelector("button")!.addEventListener("click", () => {
      document.querySelector("main")!.innerHTML =
        '<div id="comment" tabindex="0" role="textbox" contenteditable="true"></div><button>Post</button>';
    });
  });
  try {
    expect(await prepare("A considered answer")).toMatchObject({
      prepared: true,
    });
    expect(document.querySelector("#comment")!.textContent).toBe(
      "A considered answer"
    );
    expect(document.querySelector("#dm")!.textContent).toBe("");
    expect(clicks).toEqual(["Comment"]);
  } finally {
    dom.window.close();
  }
});
