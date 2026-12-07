/**
 * What to ask for when the browser a connection uses is offline. It is
 * usually a closed Chrome window or profile, so reopening it comes first;
 * every surface that reports the offline browser (the dispatch failure,
 * operation recovery, connection setup, feed reads) leads with this text.
 */
export function browserReopenInstruction(input: {
  /** The connector's declared browser origins; the first names the site. */
  origins?: readonly string[] | null;
  /** The paired browser's device label, when it has one. */
  label?: string | null;
  /** An explicit browser target names the browser instead of the connection. */
  targeted?: boolean;
  /** Who reopens it, when the caller is not the browser's owner. */
  who?: 'the user' | "the connection's owner";
}): string {
  const label = input.label?.trim() ? ` (${JSON.stringify(input.label.trim())})` : '';
  const subject = input.targeted ? 'The browser this action is set to open in' : 'The browser this connection uses';
  const site = siteHost(input.origins);
  const profile = site ? `the profile where they use ${site}` : 'the profile paired with Lobu';
  return `${subject} is offline${label}. This is usually a Chrome window or profile that was closed. Ask ${input.who ?? 'the user'} to open Chrome in ${profile}, make sure they're signed in there, and leave the window open; then try again.`;
}

function siteHost(origins: readonly string[] | null | undefined): string | null {
  for (const origin of origins ?? []) {
    try {
      return new URL(origin).hostname;
    } catch {
      // A declared origin is validated at install; skip anything unreadable.
    }
  }
  return null;
}
