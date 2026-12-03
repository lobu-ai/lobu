/**
 * Server-side identity of the Lobu Chrome extension. The extension and its
 * `chrome` connector manifest ship from the web app repository; these are the
 * facts the gateway needs about it before any browser has paired.
 */

/** The published extension's Chrome Web Store ID; also its store listing path. */
export const CHROME_WEB_STORE_EXTENSION_ID = 'jhgcecbdpnoehfnhpdfihlchjddapepi';

export const CHROME_WEB_STORE_URL = `https://chromewebstore.google.com/detail/${CHROME_WEB_STORE_EXTENSION_ID}`;

/** The connector the extension advertises once paired. */
export const CHROME_CONNECTOR_KEY = 'chrome';

/** The extension's id in the web connectors catalog (`/connectors/app/{id}`). */
export const CHROME_APP_ID = 'owletto-chrome';

export const CHROME_INSTALL_INSTRUCTIONS =
  'If no Chrome browser is paired yet, have the user install the Lobu Chrome extension from install_url and sign in to Lobu in it to pair the browser.';
