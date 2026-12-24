import type { ChromeActionDispatcher } from "@lobu/connector-sdk";

/**
 * Run page work in a tab opened with the `navigate` input `open`, and close that
 * tab however the work ends, unless the work called `keepOpen`. A failed close
 * is ignored: it must not replace the work's own error, or report a write the
 * page already confirmed as failed.
 */
export async function inScratchTab<T>(
  browser: ChromeActionDispatcher,
  open: { url: string; allowed_origins: string[] } & Record<string, unknown>,
  work: (
    tabId: number,
    currentUrl: string | undefined,
    keepOpen: () => void
  ) => Promise<T>
): Promise<T> {
  const nav = await browser.dispatch<{
    tab_id?: number;
    current_url?: string;
  }>("navigate", { ...open, new_tab: true });
  const tabId = nav.tab_id;
  if (typeof tabId !== "number") throw new Error("The browser did not open a tab");
  let keep = false;
  try {
    return await work(tabId, nav.current_url, () => {
      keep = true;
    });
  } finally {
    if (!keep)
      await browser
        .dispatch("close_tab", {
          tab_id: tabId,
          allowed_origins: open.allowed_origins,
        })
        .catch(() => undefined);
  }
}
