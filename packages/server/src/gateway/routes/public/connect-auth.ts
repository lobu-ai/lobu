import { Hono } from "hono";
import { escapeHtml } from "../../../utils/html.js";
import { renderLobuPage } from "../../auth/oauth-templates.js";
import type { ExternalAuthClient } from "../../auth/external/client.js";
import { OAuthStateStore } from "../../auth/oauth/state-store.js";
import {
  setSettingsSessionCookie,
  verifySettingsSession,
  verifySettingsToken,
} from "./settings-auth.js";
import { routeFailure } from "../../../diagnostics.js";

const AUTH_REQUEST_TTL_SECONDS = 10 * 60;
const CONNECT_OAUTH_TTL_SECONDS = 10 * 60;
const SCOPE_CONNECT = "cli:auth:connect";

interface ConnectOauthState {
  returnUrl: string;
  codeVerifier: string;
}

interface ConnectAuthRoutesConfig {
  externalAuthClient?: ExternalAuthClient;
}

function normalizeReturnUrl(
  returnUrl: string | null | undefined
): string | null {
  const value = returnUrl?.trim();
  if (!value?.startsWith("/")) {
    return null;
  }
  // Reject protocol-relative URLs and any second character that browsers
  // normalise toward a host portion. `//evil.com`, `/\evil.com`, `/\/evil.com`
  // all redirect off-origin once the browser collapses `\` → `/` in the path,
  // so only allow values whose second character is a normal path segment.
  if (value.length > 1) {
    const second = value[1];
    if (second === "/" || second === "\\") {
      return null;
    }
  }
  // CR/LF in a redirect target lets an attacker smuggle a header break into
  // any caller that interpolates this into `Location:` without re-escaping.
  // Hono escapes its own writes, but reject defensively at the trust boundary.
  if (/[\r\n]/.test(value)) {
    return null;
  }
  return value;
}

function renderPage(title: string, message: string) {
  return renderLobuPage({
    title,
    body: `<p>${escapeHtml(message)}</p><p class="note">You can return to the terminal after this page updates.</p>`,
  });
}

/**
 * Browser-based OAuth handoff used to claim a settings session via a bot
 * link or to sign in to the agent settings UI through the external IdP.
 *
 * - `GET /connect/oauth/login?returnUrl=…`   — kicks off the upstream OAuth.
 * - `GET /connect/claim?claim=…&agent=…`     — exchanges a signed claim token
 *                                              for a settings session cookie.
 * - `GET /connect/oauth/callback`             — completes the handoff.
 */
export function createConnectAuthRoutes(config: ConnectAuthRoutesConfig): Hono {
  const router = new Hono();

  const oauthStates = new OAuthStateStore<ConnectOauthState>(
    SCOPE_CONNECT,
    "connect-oauth-state",
    { ttlSeconds: CONNECT_OAUTH_TTL_SECONDS }
  );

  router.get("/connect/oauth/login", async (c) => {
    if (!config.externalAuthClient) {
      return c.html(
        renderPage(
          "OAuth Unavailable",
          "Browser OAuth login is not configured on this gateway."
        ),
        501
      );
    }

    const returnUrl = normalizeReturnUrl(c.req.query("returnUrl"));
    if (!returnUrl) {
      return c.html(
        renderPage(
          "OAuth Login Failed",
          "Missing or invalid returnUrl."
        ),
        400
      );
    }

    const existingSession = await verifySettingsSession(c);
    if (existingSession) {
      return c.redirect(returnUrl);
    }

    try {
      const codeVerifier = config.externalAuthClient.generateCodeVerifier();
      const state = await oauthStates.create({ returnUrl, codeVerifier });

      const redirectUri = new URL("/connect/oauth/callback", c.req.url).toString();
      const authUrl = await config.externalAuthClient.buildAuthUrl(
        state,
        codeVerifier,
        redirectUri
      );

      return c.redirect(authUrl);
    } catch (error) {
      throw routeFailure(c, c.html(
        renderPage(
          "OAuth Login Failed",
          "The gateway could not start the browser OAuth flow."
        ),
        500
      ), error, "Failed to start browser OAuth handoff");
    }
  });

  router.get("/connect/claim", async (c) => {
    const claim = c.req.query("claim")?.trim();
    const agentParam = c.req.query("agent")?.trim();
    if (!claim) {
      return c.html(
        renderPage("Invalid Link", "Missing claim token."),
        400
      );
    }

    const payload = await verifySettingsToken(claim);
    if (!payload) {
      return c.html(
        renderPage(
          "Link Expired",
          "This settings link has expired or is invalid. Ask the bot to send a new one."
        ),
        410
      );
    }

    setSettingsSessionCookie(c, payload);

    const targetAgentId = agentParam || payload.agentId;
    const redirectUrl = targetAgentId
      ? `/api/v1/agents/${encodeURIComponent(targetAgentId)}/config`
      : "/api/v1/agents";
    return c.redirect(redirectUrl);
  });

  router.get("/connect/oauth/callback", async (c) => {
    if (!config.externalAuthClient) {
      return c.html(
        renderPage(
          "OAuth Unavailable",
          "Browser OAuth login is not configured on this gateway."
        ),
        501
      );
    }

    const code = c.req.query("code")?.trim();
    const state = c.req.query("state")?.trim();
    if (!code || !state) {
      return c.html(
        renderPage(
          "OAuth Login Failed",
          "Missing OAuth code or state."
        ),
        400
      );
    }

    const connectState = await oauthStates.consume(state);
    if (!connectState) {
      return c.html(
        renderPage(
          "OAuth Login Expired",
          "This OAuth login request has expired. Start the flow again."
        ),
        410
      );
    }

    try {
      const redirectUri = new URL("/connect/oauth/callback", c.req.url).toString();
      const credentials = await config.externalAuthClient.exchangeCodeForToken(
        code,
        connectState.codeVerifier,
        redirectUri
      );
      const user = await config.externalAuthClient.fetchUserInfo(
        credentials.accessToken
      );

      setSettingsSessionCookie(c, {
        userId: user.sub,
        platform: "external",
        oauthUserId: user.sub,
        email: user.email,
        name: user.name,
        exp: Date.now() + AUTH_REQUEST_TTL_SECONDS * 1000,
      });

      return c.redirect(connectState.returnUrl);
    } catch (error) {
      throw routeFailure(c, c.html(
        renderPage(
          "OAuth Login Failed",
          "The gateway could not complete the browser OAuth flow."
        ),
        500
      ), error, "Failed to complete browser OAuth handoff");
    }
  });

  return router;
}
