import type { ActionResult } from "@lobu/connector-sdk";
import type { ScratchTab } from "./scratch-tab.js";

export const LINKEDIN_HOME_URL = "https://www.linkedin.com/feed/foryou/";

/** LinkedIn origins a scrape window or action tab is allowed to touch. */
export const LINKEDIN_ALLOWED_ORIGINS = ["linkedin.com", "*.linkedin.com"];

export const linkedInScratchTab = (url: string): ScratchTab => ({
  open: {
    url,
    wait_for_load: true,
    allowed_origins: LINKEDIN_ALLOWED_ORIGINS,
  },
  unavailable: "LinkedIn scratch tab was not created",
});

/** A landed path that means the paired Chrome is signed out. */
export const LINKEDIN_LOGGED_OUT_WHEN = {
  pathRegex: "/(login|authwall|uas/login|checkpoint|signup)\\b",
} as const;

/** An action's result when the paired Chrome is signed out of LinkedIn.
 *  Operation recovery reads the code, never the text. */
export function linkedInLoggedOutResult(): ActionResult {
  return {
    success: false,
    error:
      "Not logged into LinkedIn. Sign in to linkedin.com in the paired Chrome profile, then retry.",
    error_code: "AUTH_MISSING",
  };
}
