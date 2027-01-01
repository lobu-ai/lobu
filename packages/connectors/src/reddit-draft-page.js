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
  // Each box names the post it belongs to, and a reply box the comment too.
  const composer = () =>
    [...document.querySelectorAll("comment-composer-host")].find(
      (host) =>
        host.getAttribute("post-id") === postId &&
        host.getAttribute("parent-id") === commentId
    );
  const openEditor = () =>
    [
      composer()?.querySelector('shreddit-composer [contenteditable="true"]'),
      composer()
        ?.querySelector("shreddit-simple-composer")
        ?.shadowRoot?.querySelector("[contenteditable]"),
    ].find(visible);
  // Reddit's phone layout has a plain box around its editor, with the text in
  // `value`. A Safari extension sees the page's elements but none of the
  // properties or methods Reddit adds to them.
  const phoneBox = (editor) => editor.getRootNode().host;
  // One paragraph element per line; innerText would add layout breaks.
  const read = (editor) =>
    phoneBox(editor)
      ? (phoneBox(editor).value ?? editor.innerText)
      : [...editor.children].map((line) => line.textContent).join("\n");

  const comment = () =>
    byAttribute(document, "shreddit-comment", "thingid", commentId);
  const opener = () =>
    commentId
      ? byAttribute(
          comment() ?? document.createElement("div"),
          "shreddit-comment-action-row",
          "comment-id",
          commentId
        )?.querySelector('[slot="comment-reply"] button')
      : composer()?.querySelector('[data-testid="trigger-button"]');
  // Reddit loads a comment's Reply button only while its tab is in front. All
  // waits together stay well inside the browser's 80 seconds for this program.
  await kit.waitFor(() => openEditor() || visible(opener()), 15000, 45000);
  let editor = openEditor();
  // Reddit ignores the control until it finishes loading, so try again.
  for (let attempt = 0; !editor && attempt < 3 && opener(); attempt++) {
    // Reply is a button. The thread's box opens on a focus event, which Chrome
    // withholds while the side panel has focus, so call the box's own focus()
    // too. A Safari extension only has the event, from the field inside.
    kit.assertCurrent();
    if (commentId) opener().click();
    else {
      opener().shadowRoot?.querySelector("textarea,input")?.focus();
      composer().focus();
    }
    editor = await kit.waitFor(openEditor, 4000);
  }
  if (!editor)
    kit.fail(
      opener()
        ? "The comment box did not open"
        : document.hidden
          ? "Reddit loads the comment box only while its tab is in front; recreate the draft and stay on the tab until it is filled"
          : commentId && !comment()
            ? "The comment to reply to is not on the page; it may be deleted"
            : "There is no comment box; the thread may be locked, or this account may not be able to comment here"
    );

  // Reddit restores an unsent comment just after the box opens.
  await sleep(500);
  if (kit.holdsDraft(editor)) {
    if (read(editor) !== body)
      kit.fail("The comment box already has text in it; nothing was changed");
  } else {
    // The phone box ignores a paste event, and keeps typed line breaks.
    if (phoneBox(editor)) kit.insertDraftText(editor, body);
    else kit.pasteDraftText(editor, body);
    await kit.waitFor(() => read(editor) === body, 3000);
  }
  editor.scrollIntoView({ block: "center" });
  return { prepared: true, submitted: false, staged_text: read(editor) };
}
