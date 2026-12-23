// Serialized into the activated Reddit page with Function.prototype.toString(),
// so it stays plain JS with no outer bindings (see draft-page-kit.js).

/**
 * Open the thread's comment box, or one comment's reply box, and fill it when
 * it is empty. Touches only the control that opens the box; never Comment.
 */
export async function fillRedditComment(input, kit) {
  const { postId, commentId, body } = input;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const visible = (element) => element?.getClientRects().length > 0;
  const byAttribute = (root, selector, name, value) =>
    [...root.querySelectorAll(selector)].find(
      (element) => element.getAttribute(name) === value
    );
  // Chrome slows timers in a background tab, so measure time, not turns.
  // `backgroundMs` is the longest wait for the user to return to the tab.
  async function waitFor(read, ms, backgroundMs = ms) {
    const latest = performance.now() + backgroundMs;
    let deadline = performance.now() + ms;
    for (;;) {
      const found = read();
      const now = performance.now();
      if (document.hidden) deadline = Math.min(now + ms, latest);
      if (found || now >= deadline) return found;
      await sleep(100);
    }
  }
  // Each box names the post it belongs to, and a reply box the comment too.
  const composer = () =>
    [...document.querySelectorAll("comment-composer-host")].find(
      (host) =>
        host.getAttribute("post-id") === postId &&
        host.getAttribute("parent-id") === commentId
    );
  const openEditor = () => {
    const editor = composer()?.querySelector(
      'shreddit-composer [contenteditable="true"]'
    );
    return visible(editor) ? editor : null;
  };
  // One paragraph element per line; innerText would add layout breaks.
  const read = (editor) =>
    [...editor.children].map((line) => line.textContent).join("\n");

  let opener;
  if (commentId) {
    const comment = await waitFor(
      () => byAttribute(document, "shreddit-comment", "thingid", commentId),
      15000
    );
    if (!comment)
      kit.fail("The comment to reply to is not on the page; it may be deleted");
    opener = () =>
      byAttribute(
        comment,
        "shreddit-comment-action-row",
        "comment-id",
        commentId
      )?.querySelector('[slot="comment-reply"] button');
  } else {
    opener = () =>
      composer()?.querySelector('[data-testid="trigger-button"]');
  }
  // Reddit loads a comment's Reply button only while its tab is in front. All
  // waits together stay inside the 80 seconds the browser gives this program.
  await waitFor(() => openEditor() || visible(opener()), 15000, 45000);
  let editor = openEditor();
  // Reddit ignores the control until it finishes loading, so try again.
  for (let attempt = 0; !editor && attempt < 3 && opener(); attempt++) {
    // Reply is a button. The thread's box opens on a focus event, which Chrome
    // withholds while the side panel has focus, so call the box's own focus().
    if (commentId) opener().click();
    else composer().focus();
    editor = await waitFor(openEditor, 4000);
  }
  if (!editor)
    kit.fail(
      opener()
        ? "The comment box did not open"
        : document.hidden
          ? "Reddit loads the comment box only while its tab is in front; recreate the draft and stay on the tab until it is filled"
          : "There is no comment box; the thread may be locked, or this account may not be able to comment here"
    );

  // Reddit restores an unsent comment just after the box opens.
  await sleep(500);
  if (kit.holdsDraft(editor)) {
    if (read(editor) !== body)
      kit.fail("The comment box already has text in it; nothing was changed");
  } else {
    // Pasting keeps line breaks, which typed insertion drops in this editor.
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", body);
    editor.focus();
    editor.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData,
        bubbles: true,
        cancelable: true,
      })
    );
    await waitFor(() => read(editor) === body, 3000);
  }
  editor.scrollIntoView({ block: "center" });
  return { prepared: true, submitted: false, staged_text: read(editor) };
}
