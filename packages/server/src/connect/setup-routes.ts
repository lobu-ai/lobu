import { Hono } from 'hono';
import type { Env } from '../index';
import { createAuth } from '../auth';
import { isSignedInBrowserFormPost, resolveSession } from '../auth/resolve-session';
import { findExistingPersonalOrg } from '../auth/personal-org-provisioning';
import { resolveBaseUrl } from '../auth/base-url';
import { getDb } from '../db/client';
import { connectorDisplayName } from '../catalog/connector-group-display';
import { publicSetupOptions } from './setup-options';
import {
  isManagedAuthLenderSlug,
  resolveManagedAuthConnectorOffer,
} from '../workspace/managed-auth-discovery';
import { handleConnectManaged } from '../tools/admin/manage_connections/handlers/connect-managed';
import { escapeHtml } from '../utils/html';
import { renderLobuPage, renderOAuthErrorPage } from '../gateway/auth/oauth-templates';

/**
 * Back to the offer the visitor chose, so signing in never dead-ends. A path,
 * so the visitor stays on the host they started on, a per-org subdomain included.
 */
function loginContinuation(org: string, connector: string): string {
  const callbackUrl = `/connect/managed?${new URLSearchParams({ org, connector })}`;
  return `/auth/login?${new URLSearchParams({ callbackUrl })}`;
}

/** The consent-only lender grant a connect token was issued for, if any. */
async function managedGrantForConnectToken(
  token: string
): Promise<{ org: string; connectorKey: string; slug: string; status: string } | null> {
  const rows = (await getDb()`
    SELECT o.slug AS org, c.connector_key, c.slug, c.status
    FROM connect_tokens ct
    JOIN connections c ON c.id = ct.connection_id AND c.deleted_at IS NULL
    JOIN "organization" o ON o.id = c.organization_id
    WHERE ct.token = ${token}
      AND c.config->>'consent_only' = 'true'
    LIMIT 1
  `) as unknown as Array<{ org: string; connector_key: string; slug: string; status: string }>;
  const row = rows[0];
  if (!row || !isManagedAuthLenderSlug(row.org)) return null;
  return { org: row.org, connectorKey: row.connector_key, slug: row.slug, status: row.status };
}

/** Every dead end a human can reach needs a way back into the product. */
function errorPage(code: string, title: string, description: string): string {
  return renderOAuthErrorPage(code, description, {
    title,
    actionUrl: '/',
    actionLabel: 'Return to Lobu',
  });
}

/**
 * The grant owner is not a member of the lender, so this page is the only
 * place a person sees the value their local config needs.
 */
function grantReadyPage(org: string, connectorName: string, connectionSlug: string): string {
  const managedBy = `managedBy: { org: ${JSON.stringify(org)}, connectionSlug: ${JSON.stringify(connectionSlug)} }`;
  return renderLobuPage({
    title: 'Managed connection ready',
    body: `<p>Your ${escapeHtml(connectorName)} authorization is ready. No provider data has been synced to the cloud.</p><p>Add this to the connection in your local <code>lobu.config.ts</code>, then run <code>lobu apply</code> with the same cloud login:</p><pre><code>${escapeHtml(managedBy)}</code></pre><p class="note">You can close this page.</p>`,
  });
}

/** GET only advertises public metadata. Consent is an explicit same-origin POST. */
export interface SetupRouteDeps {
  publicOptions: typeof publicSetupOptions;
  resolveOffer: typeof resolveManagedAuthConnectorOffer;
  session(request: Request, env: Env): Promise<{ user: { id: string } } | null>;
  home(userId: string): Promise<{ id: string } | null>;
  connect: typeof handleConnectManaged;
  origin(request: Request): string;
  grantForToken: typeof managedGrantForConnectToken;
}
const DEFAULT_DEPS: SetupRouteDeps = {
  publicOptions: publicSetupOptions,
  resolveOffer: resolveManagedAuthConnectorOffer,
  session: async (request, env) => resolveSession(await createAuth(env, request), request.headers),
  home: (userId) => findExistingPersonalOrg(userId, getDb()),
  connect: handleConnectManaged,
  origin: (request) => resolveBaseUrl({ request }),
  grantForToken: managedGrantForConnectToken,
};
export function createSetupRoutes(deps: SetupRouteDeps = DEFAULT_DEPS) {
  const setupRoutes = new Hono<{ Bindings: Env }>();
  setupRoutes.get('/api/connection-options', async (c) => {
    const key = c.req.query('connector_key');
    if (!key || key.length > 200) return c.json({ error: 'connector_key is required' }, 400);
    c.header('Cache-Control', 'no-store');
    return c.json(await deps.publicOptions(key, deps.origin(c.req.raw)));
  });

  setupRoutes.get('/connect/managed', async (c) => {
    const org = c.req.query('org') ?? '';
    const connector = c.req.query('connector') ?? '';
    // Offer availability is per-org mutable state; caching a 404 outlives the
    // org republishing the offer.
    c.header('Cache-Control', 'no-store');
    if (
      !org ||
      !connector ||
      org.length > 200 ||
      connector.length > 200 ||
      !(await deps.resolveOffer({ organizationSlug: org, connectorKey: connector }))
    ) {
      return c.html(
        errorPage(
          'managed_offer_unavailable',
          'Connection option unavailable',
          'This managed app is no longer available. Return to Lobu and refresh connection options.'
        ),
        404
      );
    }
    const session = await deps.session(c.req.raw, c.env);
    if (!session?.user) {
      return c.redirect(loginContinuation(org, connector), 302);
    }
    return c.html(
      renderLobuPage({
        title: `Connect ${await connectorDisplayName(connector)}`,
        // The page submits itself: the provider's own consent screen is the
        // approval step, so a second click here only adds friction. GET stays
        // side-effect free (prefetchers and link previews run no script), and
        // the POST keeps its same-origin check. The button is the no-script
        // fallback.
        body: `<p>Use the managed app provided by ${escapeHtml(org)}. This creates or reuses a private authorization for your account. It does not sync provider data into the cloud, and you do not join ${escapeHtml(org)}.</p><form id="managed-consent" method="post"><button class="btn" type="submit">Continue to account authorization</button></form><p class="note">You can use the authorized connection with your local Lobu runtime after signing its CLI into this cloud.</p><script>document.getElementById('managed-consent').submit();</script>`,
      })
    );
  });

  // Where consent for a managed grant lands. Keyed by the connect token the
  // browser just used, so it needs no session and reveals only that grant.
  setupRoutes.get('/connect/managed/result', async (c) => {
    c.header('Cache-Control', 'no-store');
    const token = c.req.query('token') ?? '';
    const grant = token && token.length <= 200 ? await deps.grantForToken(token) : null;
    if (!grant)
      return c.html(
        errorPage(
          'managed_grant_unavailable',
          'Connection unavailable',
          'This authorization link is no longer valid. Return to Lobu and start the managed connection again.'
        ),
        404
      );
    const connectorName = await connectorDisplayName(grant.connectorKey);
    if (grant.status === 'active') return c.html(grantReadyPage(grant.org, connectorName, grant.slug));
    const retry = `/connect/managed?${new URLSearchParams({ org: grant.org, connector: grant.connectorKey })}`;
    return c.html(
      renderLobuPage({
        title: 'Authorization not completed',
        body: `<p>${escapeHtml(connectorName)} was not authorized, so nothing was connected.</p><div class="actions"><a class="btn" href="${escapeHtml(retry)}">Try again</a></div>`,
      })
    );
  });

  setupRoutes.post('/connect/managed', async (c) => {
    // Better Auth also accepts bearer sessions; this form must use its browser cookie.
    if (!isSignedInBrowserFormPost(c.req.raw))
      return c.json({ error: 'Use the signed-in browser setup page.' }, 403);
    // Validated before the session read so an expired cookie can be sent back
    // through login with the offer intact.
    const org = c.req.query('org') ?? '';
    const connector = c.req.query('connector') ?? '';
    c.header('Cache-Control', 'no-store');
    if (!org || !connector || org.length > 200 || connector.length > 200)
      return c.html(
        errorPage(
          'managed_setup_option_invalid',
          'Connection option unavailable',
          'This setup link is incomplete. Return to Lobu and pick the managed app again.'
        ),
        400
      );
    const session = await deps.session(c.req.raw, c.env);
    // A form POST is a browser navigation: JSON here strands the person on the
    // consent page whose session simply expired while it sat open. 303, not
    // 302, because /auth/login only serves GET and only 303 *specifies* the
    // method change -- 302 leaves it to de-facto browser convention.
    if (!session?.user) return c.redirect(loginContinuation(org, connector), 303);
    const home = await deps.home(session.user.id);
    if (!home)
      return c.html(
        errorPage(
          'personal_workspace_missing',
          'Finish setting up your account',
          'Open Lobu to finish account setup, then return here to authorize the managed app.'
        ),
        409
      );
    const result = await deps.connect(
      { action: 'connect_managed', managed_by_org: org, connector_key: connector },
      {
        organizationId: home.id,
        // No chat turn behind this call (authz/device-access.ts).
        sourceContext: null,
        userId: session.user.id,
        memberRole: 'owner',
        isAuthenticated: true,
        tokenType: 'session',
        scopedToOrg: true,
        allowCrossOrg: false,
        grantedOrganizationIds: null,
        directSearchFederation: false,
        requestUrl: c.req.url,
        baseUrl: deps.origin(c.req.raw),
      }
    );
    if ('error' in result)
      return c.html(
        errorPage('managed_connect_failed', 'Connection setup needs attention', result.error),
        400
      );
    if ('connect_url' in result && result.connect_url) return c.redirect(result.connect_url, 303);
    if (!('status' in result) || result.status !== 'active') {
      const instructions =
        'instructions' in result
          ? result.instructions
          : 'Complete connection setup in Lobu, then return here.';
      return c.html(
        errorPage('managed_connect_incomplete', 'Connection setup needs attention', instructions),
        409
      );
    }
    const slug = 'slug' in result && typeof result.slug === 'string' ? result.slug : null;
    if (!slug)
      return c.html(
        errorPage(
          'managed_connect_incomplete',
          'Connection setup needs attention',
          'Complete connection setup in Lobu, then return here.'
        ),
        409
      );
    return c.html(grantReadyPage(org, await connectorDisplayName(connector), slug));
  });

  return setupRoutes;
}
export const setupRoutes = createSetupRoutes();
