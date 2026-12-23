import type { ChromeActionDispatcher } from "@lobu/connector-sdk";

export interface ScratchTab {
  /** `navigate` input for the new tab. */
  open: { url: string; allowed_origins: string[] } & Record<string, unknown>;
  /** Thrown when the browser returns no tab. */
  unavailable: string;
  /** Leave the tab open for the user. */
  keepOpen?: boolean;
}

/**
 * Run page work in a tab opened for it, and close that tab however the work
 * ends. A failed close is ignored: it must not replace the work's own error, or
 * report a write the page already confirmed as failed.
 */
export async function inScratchTab<T>(
  browser: ChromeActionDispatcher,
  { open, unavailable, keepOpen }: ScratchTab,
  work: (tabId: number, currentUrl: string | undefined) => Promise<T>
): Promise<T> {
  const nav = await browser.dispatch<{
    tab_id?: number;
    current_url?: string;
  }>("navigate", { ...open, new_tab: true });
  const tabId = nav.tab_id;
  if (typeof tabId !== "number") throw new Error(unavailable);
  try {
    return await work(tabId, nav.current_url);
  } finally {
    if (!keepOpen)
      await browser
        .dispatch("close_tab", {
          tab_id: tabId,
          allowed_origins: open.allowed_origins,
        })
        .catch(() => undefined);
  }
}
