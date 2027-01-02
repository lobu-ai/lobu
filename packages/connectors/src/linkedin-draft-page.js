// Serialized into the activated LinkedIn page with Function.prototype.toString(),
// so each program stays plain JS: no syntax a transform would rewrite, no outer
// bindings. Each gets its input and the shared page kit (draft-page-kit.js).
/** Serialized as one closed function; never clicks Send/Post or presses Enter. */
export async function fillLinkedInDraft(input, kit) {
  // Every composer selector, in one place for when LinkedIn's markup changes.
  const selectors = {
    message: {
      selectedRow: ".msg-conversations-container__convo-item-link--active",
      selectedRowName: ".msg-conversation-listitem__participant-names",
      thread: ".msg-thread",
      threadTitle: ".msg-entity-lockup__entity-title",
      threadMessages:
        '.msg-s-event-listitem[data-event-urn^="urn:li:msg_message:"]',
      editor: '.msg-form [contenteditable="true"][role="textbox"]',
      attachment:
        '.msg-form__attachment, .msg-form__attachments [data-attachment-id], input[type="file"]:disabled',
    },
    // "Start a post" opens a native <dialog> holding a Tiptap editor.
    post: {
      openComposer: 'dialog[open] [contenteditable="true"]',
      opener: '[role="button"]',
      openerName: "Start a post",
      editor:
        'dialog[open] .tiptap.ProseMirror[contenteditable="true"][role="textbox"]',
      dialog: "dialog",
      attachment: 'input[type="file"]:disabled, [data-attachment-id]',
      // Opening the composer routes the tab here.
      composeUrl: "https://www.linkedin.com/sharing/compose",
    },
  };
  const { fail } = kit;
  if (location.href !== input.url)
    fail("The activated page is not the requested draft target");
  const visible = (element) =>
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== "hidden";
  let editor;
  if (input.kind === "prepare_message") {
    // LinkedIn may open a deep link without rendering its selected inbox row.
    // In that case, match the thread ID decoded from each rendered message URN
    // against the URL. The URL alone can outlive a stale thread during routing.
    function decodeThreadToken(token) {
      try {
        const value = decodeURIComponent(token);
        if (!/^2-[A-Za-z0-9_-]+={0,2}$/.test(value)) return "";
        return atob(value.slice(2).replace(/-/g, "+").replace(/_/g, "/"));
      } catch {
        return "";
      }
    }
    function messagesMatchThread(thread) {
      const target = decodeThreadToken(location.pathname.split("/").at(-2));
      if (!target) return false;
      const messages = thread.querySelectorAll(
        selectors.message.threadMessages
      );
      return (
        messages.length > 0 &&
        [...messages].every((message) => {
          const token = message
            .getAttribute("data-event-urn")
            ?.match(/,(2-[A-Za-z0-9_-]+={0,2})\)$/)?.[1];
          // The payload is a message ID followed by "&" and the thread ID.
          const decoded = token ? decodeThreadToken(token) : "";
          const separator = decoded.lastIndexOf("&");
          return separator > 0 && decoded.slice(separator + 1) === target;
        })
      );
    }
    const name = (element) =>
      (element?.textContent ?? "").replace(/\s+/g, " ").trim();
    const selected = [
      ...document.querySelectorAll(selectors.message.selectedRow),
    ].filter(visible);
    const threads = [
      ...document.querySelectorAll(selectors.message.thread),
    ].filter(visible);
    if (threads.length !== 1) fail("Exactly one conversation must be open");
    const headers = [
      ...threads[0].querySelectorAll(selectors.message.threadTitle),
    ].filter(visible);
    const selectedName =
      selected.length === 1
        ? name(selected[0].querySelector(selectors.message.selectedRowName))
        : "";
    const headerName = headers.length === 1 ? name(headers[0]) : "";
    const matchesRecipient =
      selected.length === 0
        ? messagesMatchThread(threads[0])
        : selectedName === headerName;
    if (!headerName || !matchesRecipient)
      fail("The selected conversation does not match the requested recipient");
    const editors = [
      ...threads[0].querySelectorAll(selectors.message.editor),
    ].filter(visible);
    if (editors.length !== 1)
      fail("The conversation message composer is unavailable");
    editor = editors[0];
    if (threads[0].querySelector(selectors.message.attachment)) {
      fail("The conversation already has an attachment draft");
    }
  } else if (input.kind === "prepare_post") {
    if (document.querySelector(selectors.post.openComposer))
      fail("A composer is already open; finish or close it first");
    const openers = () =>
      [...document.querySelectorAll(selectors.post.opener)].filter(
        (button) =>
          visible(button) &&
          (button.getAttribute("aria-label") ?? button.textContent)?.trim() ===
            selectors.post.openerName
      );
    const editors = () =>
      [...document.querySelectorAll(selectors.post.editor)].filter(visible);
    // LinkedIn lays this control out only while its tab is in front.
    await kit.waitFor(() => openers().length > 0, 15000, 45000);
    if (openers().length !== 1)
      fail(
        document.hidden
          ? "LinkedIn shows Start a post only while its tab is in front; recreate the draft and stay on the tab until it is filled"
          : "The personal post composer entry point is unavailable"
      );
    kit.allowNavigation(selectors.post.composeUrl);
    openers()[0].click();
    await kit.waitFor(() => editors().length === 1, 10000);
    if (editors().length === 1) editor = editors()[0];
    if (!editor) fail("The personal post composer did not open");
    const dialog = editor.closest(selectors.post.dialog);
    if (!dialog || dialog.querySelector(selectors.post.attachment))
      fail("The post composer is not an empty text draft");
  } else fail("Unsupported draft action");
  const expectedUrl =
    input.kind === "prepare_post" ? selectors.post.composeUrl : input.url;
  if (!editor || location.href !== expectedUrl)
    fail("The activated target changed");
  kit.refuseExistingDraft(editor);
  kit.insertDraftText(editor, input.body);
  kit.verifyDraftText(editor, input.body);
  return {
    prepared: true,
    submitted: false,
    url: input.url,
    message:
      input.kind === "prepare_message"
        ? "Draft ready. Review it and click Send in LinkedIn."
        : "Draft ready. Review it and click Post in LinkedIn.",
  };
}

/**
 * Open the post's comment composer if collapsed, then fill it. A composer
 * that already holds this draft is reported prepared without retyping; any
 * other existing text is preserved and refused.
 */
export async function fillLinkedInComment(input, kit) {
  const composerSelectors = [
    ".comments-comment-box-comment__text-editor .ql-editor",
    ".comments-comment-box__form .ql-editor",
    "form.comments-comment-box__form div.ql-editor",
    "div.comments-comment-texteditor .ql-editor",
    'div.ql-editor[contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'div[contenteditable="true"][aria-label*="comment" i]',
    'div[contenteditable="true"][data-placeholder*="comment" i]',
  ];
  const commentRegions =
    '.comments-comment-box, .feed-shared-update-v2__comments-container, [class*="comments-comment"]';
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function visible(el) {
    if (!el) return false;
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0")
      return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // The messaging overlay on the same page has a text box of its own.
  const inMessaging = (el) => el.closest('[class*="msg-"]');
  const isCommentBox = (el) => visible(el) && !inMessaging(el);

  function findComposer() {
    for (const sel of composerSelectors) {
      const el = [...document.querySelectorAll(sel)].find(isCommentBox);
      if (el) return el;
    }
    // Broader: any visible contenteditable textbox in a comments region.
    for (const region of document.querySelectorAll(commentRegions)) {
      const el = [
        ...region.querySelectorAll('[contenteditable="true"]'),
      ].find(isCommentBox);
      if (el) return el;
    }
    return null;
  }

  // SAFETY: never click submit controls. Only the human posts.
  function isSubmitLabel(label) {
    const n = String(label || "").replace(/\s+/g, " ").trim();
    if (/^(post|submit|send|publish|share)$/i.test(n)) return true;
    if (/^(post|submit|send)\s+(comment|reply)$/i.test(n)) return true;
    return false;
  }
  function isOpenLabel(label) {
    if (isSubmitLabel(label)) return false;
    const n = String(label || "").replace(/\s+/g, " ").trim();
    return (
      /^comment$/i.test(n) ||
      /^comments$/i.test(n) ||
      /^comment on /i.test(n) ||
      /^leave a comment/i.test(n) ||
      /^post a comment/i.test(n)
    );
  }

  function findOpener() {
    // SAFETY: an open comment box labels its submit button "Comment" as well,
    // so while any text box exists, even one not recognized, nothing is clicked.
    const boxes = [
      ...document.querySelectorAll('[contenteditable="true"]'),
      ...[...document.querySelectorAll("textarea")].filter(visible),
    ];
    if (boxes.some((el) => !inMessaging(el))) return undefined;
    return [...document.querySelectorAll('button, [role="button"]')].find(
      (el) =>
        visible(el) &&
        // A button that would submit a form is never an opener.
        !(el.form && el.type === "submit") &&
        isOpenLabel(
          el.getAttribute("aria-label") || el.innerText || el.textContent
        )
    );
  }

  await kit.waitFor(() => findComposer() || findOpener(), 15000, 45000);
  let composer = findComposer();
  // LinkedIn ignores the control until it finishes loading, so try again.
  for (let attempt = 0; !composer && attempt < 3; attempt++) {
    kit.assertCurrent();
    findOpener()?.click();
    composer = await kit.waitFor(findComposer, 4000);
  }
  if (!composer)
    return { prepared: false, submitted: false, reason: "composer_not_found" };
  // LinkedIn restores an unsent comment just after the box opens.
  await sleep(600);
  if (kit.holdsDraft(composer)) {
    return kit.holdsThisDraft(composer, input.body)
      ? { prepared: true, submitted: false, reason: "already_prepared" }
      : { prepared: false, submitted: false, reason: "existing_draft" };
  }
  kit.insertDraftText(composer, input.body);
  await sleep(100);
  kit.verifyDraftText(composer, input.body);
  // Scroll composer into view so the human sees the draft. Do NOT click Post.
  try {
    composer.scrollIntoView({ block: "center", behavior: "smooth" });
  } catch {}
  return { prepared: true, submitted: false, reason: "typed" };
}
