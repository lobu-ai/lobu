// Serialized into an activated page with Function.prototype.toString(), so
// each function stays plain JS: no syntax a transform would rewrite, no outer
// bindings. The runner hands draftTextMatches to draftPageKit for that reason.

/**
 * Whether a composer's read-back text is the requested draft. Editors store
 * the same text differently: CRLF or LF line ends, the nonbreaking spaces
 * Chrome writes at line boundaries, surrounding whitespace, and Unicode
 * composition (X re-composes NFD input to NFC). Runs in the connector for
 * drafts typed through the browser, and in the page through draftPageKit.
 */
export function draftTextMatches(expected, actual) {
  const canonical = (value) =>
    String(value)
      .replace(/\r\n/g, "\n")
      .replace(/\u00a0/g, " ")
      .trim()
      .normalize("NFC");
  return canonical(expected) === canonical(actual);
}

/**
 * Page-side helpers every site's draft page program receives as its second
 * argument. Site programs keep only site specifics: how to open the composer,
 * its selectors, and the submit control they must never touch. Nothing here
 * clicks, submits or presses Enter. `label` prefixes every failure.
 */
export function draftPageKit(textMatches, label) {
  function fail(message) {
    throw new Error(`${label}: ${message}`);
  }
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
  /** Whether the composer holds exactly this draft, as the user reads it. */
  function holdsThisDraft(editor, body) {
    const multiline = body.replace(/\r\n/g, "\n").trim().includes("\n");
    const inserted = multiline ? insertedLines(editor) : null;
    return textMatches(
      body,
      inserted ?? editor.innerText ?? editor.textContent ?? ""
    );
  }
  /** Whether the composer already holds text or embedded content. */
  function holdsDraft(editor) {
    return Boolean(
      (editor.textContent ?? "").trim() ||
        editor.querySelector("img,video,audio,[contenteditable=false]")
    );
  }
  return {
    fail,
    holdsDraft,
    holdsThisDraft,
    /** Never overwrite what the user or an earlier run left in the composer. */
    refuseExistingDraft(editor) {
      if (holdsDraft(editor)) fail("The composer already contains a draft");
    },
    /** Insert the draft as typed text. Never presses Enter, which can submit. */
    insertDraftText(editor, body) {
      editor.focus();
      if (!document.execCommand("insertText", false, body))
        fail("The browser could not fill the draft");
    },
    /** Read the composer back; a draft that did not land fails loudly. */
    verifyDraftText(editor, body) {
      if (!holdsThisDraft(editor, body))
        fail("The draft text could not be verified; review the composer");
    },
  };
}
