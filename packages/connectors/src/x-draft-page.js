// Serialized into the activated X page with Function.prototype.toString(), so it
// stays plain JS with no outer bindings (see draft-page-kit.js).

/**
 * Fill the reply box of one post when it is empty. On a phone X has no box
 * under the post, so its reply icon is pressed to open one. Never clicks the
 * button that sends, and never presses a key.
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
  // Phones get a plain textarea. Elsewhere there is one block per line;
  // innerText would add layout breaks.
  const read = (box) =>
    box.value ??
    [...box.querySelectorAll('[data-block="true"]')]
      .map((line) => line.textContent)
      .join("\n");
  const hasThisDraft = (box) => kit.textMatches(body, read(box));

  /**
   * Whether the article is this post. Its own link holds its time. A post that
   * quotes this one has such a link too, inside a card that is itself a link.
   */
  const isThisPost = (article) =>
    [...article.querySelectorAll("a[href]")].some(
      (link) =>
        link.querySelector("time") &&
        !link.parentElement.closest('[role="link"]') &&
        link.pathname.split("/").includes(postId)
    );
  /** The icon under this very post that opens X's reply screen, if usable. */
  const opener = () => {
    const posts = [...document.querySelectorAll("article")].filter(isThisPost);
    return posts.length === 1
      ? posts[0].querySelector(
          '[data-testid="reply"]:not([aria-disabled="true"], :disabled)'
        )
      : null;
  };
  const replyScreen = new URL("/compose/post", location.href);
  let opened = false;

  /** The one reply box, or a refusal that leaves the page as it was. */
  function replyBox() {
    if (
      !location.pathname.split("/").includes(postId) &&
      !(opened && location.pathname === replyScreen.pathname)
    )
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

  const ready = () => boxes()[0] && composerAround(boxes()[0]);
  await kit.waitFor(() => ready() || opener(), 15000, 45000);
  // Where X does put a box under the post, it can come later than the icon.
  if (!(await kit.waitFor(ready, 4000, 45000)) && opener()) {
    kit.allowNavigation(replyScreen.href);
    opened = true;
    opener().click();
    await kit.waitFor(ready, 10000, 45000);
  }
  kit.assertCurrent();
  replyBox().focus();
  // X restores an unsent draft, media included, once its box takes focus.
  await new Promise((resolve) => setTimeout(resolve, 500));
  let box = replyBox();
  if (!hasThisDraft(box)) {
    if (box.value === undefined) kit.pasteDraftText(box, body);
    else kit.insertDraftText(box, body);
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
