// Serialized into an activated page with Function.prototype.toString(), so
// each function stays plain JS with no outer bindings; the runner hands
// draftTextMatches to draftPageKit for that reason.

/**
 * Whether a composer's read-back is the draft, ignoring how editors store the
 * same text: CRLF, Chrome's nonbreaking spaces at line boundaries, surrounding
 * whitespace, and Unicode composition (X re-composes NFD input to NFC).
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
 * Page-side helpers every site page program receives as its second argument.
 * Nothing here clicks, submits or presses Enter. `label` prefixes failures.
 * @param {((nextUrl?: string) => void) | null} guard
 */
export function draftPageKit(textMatches, label, guard = null) {
  const assertCurrent = () => guard?.();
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
      (editor.value ?? editor.textContent ?? "").trim() ||
        editor.querySelector("img,video,audio,[contenteditable=false]")
    );
  }
  function focusEmpty(editor) {
    assertCurrent();
    editor.focus();
    assertCurrent();
    // An in-page editor may redirect focus or restore a saved draft on focus.
    // insertText acts on the selection, not on the element we called focus on.
    if (guard && (editor.getRootNode().activeElement !== editor || holdsDraft(editor)))
      fail("The composer changed while gaining focus");
  }
  return {
    fail,
    assertCurrent,
    allowNavigation: (url) => guard?.(url),
    textMatches,
    holdsDraft,
    holdsThisDraft,
    /**
     * Wait until `read` returns something, up to `ms` with the tab in front.
     * Sites hold back parts of a page until then, so `backgroundMs` is the
     * longest wait for the user to come back. Chrome slows timers in a
     * background tab, so this measures time, not turns.
     */
    async waitFor(read, ms, backgroundMs = ms) {
      const latest = performance.now() + backgroundMs;
      let deadline = performance.now() + ms;
      for (;;) {
        assertCurrent();
        const found = read();
        const now = performance.now();
        if (document.hidden) deadline = Math.min(now + ms, latest);
        if (found || now >= deadline) return found;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    /** Never overwrite what the user or an earlier run left in the composer. */
    refuseExistingDraft(editor) {
      if (holdsDraft(editor)) fail("The composer already contains a draft");
    },
    /** Insert the draft as typed text. Never presses Enter, which can submit. */
    insertDraftText(editor, body) {
      focusEmpty(editor);
      if (!document.execCommand("insertText", false, body))
        fail("The browser could not fill the draft");
    },
    /**
     * Paste the draft, for editors that lose line breaks in inserted text.
     * Works without page focus, and never presses Enter.
     */
    pasteDraftText(editor, body) {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", body);
      focusEmpty(editor);
      editor.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData,
          bubbles: true,
          cancelable: true,
        })
      );
    },
    /** Read the composer back; a draft that did not land fails loudly. */
    verifyDraftText(editor, body) {
      if (!holdsThisDraft(editor, body))
        fail("The draft text could not be verified; review the composer");
    },
  };
}
