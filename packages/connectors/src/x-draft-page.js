// Serialized into the activated X page with Function.prototype.toString(), so it
// stays plain JS with no outer bindings (see draft-page-kit.js).

/**
 * Fill the reply box under one post when it is empty. Never clicks anything,
 * Reply included, and never presses a key.
 */
export async function fillXReply(input, kit) {
  const { postId, body } = input;
  const replyButton =
    '[data-testid="tweetButtonInline"], [data-testid="tweetButton"]';
  const boxes = () =>
    document.querySelectorAll('[data-testid="tweetTextarea_0"]');
  // The part of the page holding the box and its Reply button. X keeps photos,
  // videos and GIFs there, beside the box rather than in it. Not the toolbar,
  // which X adds only once the box is in use.
  const composerAround = (box) => {
    let around = box;
    while (around && !around.querySelector(replyButton))
      around = around.parentElement;
    return around;
  };
  // One block per line; innerText would add layout breaks.
  const read = (box) =>
    [...box.querySelectorAll('[data-block="true"]')]
      .map((line) => line.textContent)
      .join("\n");
  const hasThisDraft = (box) => kit.textMatches(body, read(box));

  /** The one reply box, or a refusal that leaves the page as it was. */
  function replyBox() {
    if (!location.pathname.split("/").includes(postId))
      kit.fail("The tab moved to another page; nothing was filled");
    const found = boxes();
    if (found.length > 1)
      kit.fail(
        "Another composer is open over the reply box; close it, then retry. Nothing was filled"
      );
    const box = found[0];
    const composer = box && composerAround(box);
    if (!composer)
      kit.fail("There is no reply box; replies to this post may be limited");
    if (
      composer.querySelector('[data-testid="attachments"]') ||
      (kit.holdsDraft(box) && !hasThisDraft(box))
    )
      kit.fail(
        "The reply composer already contains a draft; finish or clear it in X, then retry. Nothing was filled"
      );
    return box;
  }

  await kit.waitFor(() => boxes()[0] && composerAround(boxes()[0]), 15000, 45000);
  replyBox().focus();
  // X restores an unsent draft, media included, once its box takes focus.
  await new Promise((resolve) => setTimeout(resolve, 500));
  let box = replyBox();
  if (!hasThisDraft(box)) {
    kit.pasteDraftText(box, body);
    await kit.waitFor(() => boxes()[0] && hasThisDraft(boxes()[0]), 3000);
    box = boxes()[0];
    if (!box) kit.fail("The reply box closed while it was being filled");
  }
  box.scrollIntoView({ block: "center" });
  const button = composerAround(box)?.querySelector(replyButton);
  return {
    prepared: true,
    submitted: false,
    staged_text: read(box),
    // X's own verdict: it disables Reply when the draft breaks one of its rules,
    // above all its weighted length (a URL counts 23, CJK and emoji 2).
    submit_enabled: button
      ? button.getAttribute("aria-disabled") !== "true"
      : null,
  };
}
