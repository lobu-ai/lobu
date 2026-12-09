// Serialized into the activated LinkedIn page with Function.prototype.toString(),
// so it stays plain JS: no syntax a transform would rewrite, no outer bindings.
/** Serialized as one closed function; never clicks Send/Post or presses Enter. */
export async function fillLinkedInDraft(input) {
  function fail(message) {
    throw new Error(`LinkedIn draft: ${message}`);
  }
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
        '.msg-s-event-listitem[data-event-urn^="urn:li:msg_message:"]'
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
      ...document.querySelectorAll(
        ".msg-conversations-container__convo-item-link--active"
      ),
    ].filter(visible);
    const threads = [...document.querySelectorAll(".msg-thread")].filter(
      visible
    );
    if (threads.length !== 1) fail("Exactly one conversation must be open");
    const headers = [
      ...threads[0].querySelectorAll(".msg-entity-lockup__entity-title"),
    ].filter(visible);
    const selectedName =
      selected.length === 1
        ? name(
            selected[0].querySelector(
              ".msg-conversation-listitem__participant-names"
            )
          )
        : "";
    const headerName = headers.length === 1 ? name(headers[0]) : "";
    const matchesRecipient =
      selected.length === 0
        ? messagesMatchThread(threads[0])
        : selectedName === headerName;
    if (!headerName || !matchesRecipient)
      fail("The selected conversation does not match the requested recipient");
    const editors = [
      ...threads[0].querySelectorAll(
        '.msg-form [contenteditable="true"][role="textbox"]'
      ),
    ].filter(visible);
    if (editors.length !== 1)
      fail("The conversation message composer is unavailable");
    editor = editors[0];
    if (
      threads[0].querySelector(
        '.msg-form__attachment, .msg-form__attachments [data-attachment-id], input[type="file"]:disabled'
      )
    ) {
      fail("The conversation already has an attachment draft");
    }
  } else if (input.kind === "prepare_post") {
    if (document.querySelector('[role="dialog"] [contenteditable="true"]'))
      fail("A composer is already open; finish or close it first");
    const buttons = [
      ...document.querySelectorAll(
        'button, a[href="https://www.linkedin.com/preload/sharebox/?"]'
      ),
    ].filter(
      (button) =>
        visible(button) && button.textContent?.trim() === "Start a post"
    );
    if (buttons.length !== 1)
      fail("The personal post composer entry point is unavailable");
    buttons[0].click();
    for (let attempt = 0; attempt < 40; attempt++) {
      const editors = [
        ...document.querySelectorAll(
          '[role="dialog"] [contenteditable="true"][role="textbox"], [role="dialog"] .ql-editor[contenteditable="true"]'
        ),
      ].filter(visible);
      if (editors.length === 1) {
        editor = editors[0];
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!editor) fail("The personal post composer did not open");
    const dialog = editor.closest('[role="dialog"]');
    if (
      !dialog ||
      dialog.querySelector('input[type="file"]:disabled, [data-attachment-id]')
    )
      fail("The post composer is not an empty text draft");
  } else fail("Unsupported draft action");
  if (!editor || location.href !== input.url)
    fail("The activated target changed");
  if (
    (editor.textContent ?? "").trim() ||
    editor.querySelector("img,video,audio,[contenteditable=false]")
  )
    fail("The composer already contains a draft");
  editor.focus();
  if (!document.execCommand("insertText", false, input.body))
    fail("The browser could not fill the draft");
  const normalized = (value) => value.replace(/\r\n/g, "\n").trim();
  const expected = normalized(input.body);
  // Chrome's plain-text insertion uses one block per line. innerText adds
  // layout breaks around paragraphs and empty blocks, so read those lines
  // from the DOM when the editor has Chrome's plain insertion structure.
  function insertedLines(element) {
    const blocks = [...element.childNodes];
    const lines = [];
    if (blocks[0]?.nodeType === Node.TEXT_NODE)
      lines.push(blocks.shift().textContent);
    if (blocks.length === 0) return null;
    for (const block of blocks) {
      if (block.nodeName !== "P" && block.nodeName !== "DIV") return null;
      if (
        block.childElementCount > 0 &&
        !(block.childNodes.length === 1 && block.firstChild.nodeName === "BR")
      )
        return null;
      lines.push(block.textContent);
    }
    return lines.join("\n");
  }
  const inserted = expected.includes("\n") ? insertedLines(editor) : null;
  // Chrome can store spaces at line boundaries as nonbreaking spaces.
  const textMatches =
    inserted === null
      ? normalized(editor.innerText ?? editor.textContent ?? "") === expected
      : normalized(inserted.replace(/\u00a0/g, " ")) ===
        expected.replace(/\u00a0/g, " ");
  if (!textMatches)
    fail("The draft text could not be verified; review the composer");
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
