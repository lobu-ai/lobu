import { createHash } from "node:crypto";
import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { passkey } from "@better-auth/passkey";
import { APIError, betterAuth } from "better-auth";
import { getOAuthState } from "better-auth/api";
import { magicLink, organization, phoneNumber } from "better-auth/plugins";
import { bearer } from "better-auth/plugins/bearer";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { Kysely } from "kysely";
import { getBuiltinProviderConfig, getSharedOAuthCallbackUrl } from "../connect/oauth-providers";
import { getAuthDialect, getDb } from "../db/client";
import { sendTransactionalEmail } from "../email/send";
import {
	InvitationEmail,
	invitationSubject,
} from "../email/templates/invitation";
import {
	authorizeAppSubject,
	MagicLinkEmail,
	magicLinkSubject,
} from "../email/templates/magic-link";
import {
	PasswordResetEmail,
	passwordResetSubject,
} from "../email/templates/password-reset";
import { WelcomeEmail, welcomeSubject } from "../email/templates/welcome";
import { signupAssistantFromCallback } from "../email/welcome-first-task";
import type { Env } from "../index";
import { notifyInvitationReceived } from "../notifications/triggers";
import { recordLifecycleEvent, recordWorkspaceChangeEvent } from "../utils/insert-event";
import logger from "../utils/logger";
import {
	deleteInviteeEntity,
	ensureMemberEntity,
	updateMemberEntityStatus,
} from "../utils/member-entity";
import {
	getConfiguredPublicOrigin,
	normalizeHost,
} from "../utils/public-origin";
import { TtlCache } from "../utils/ttl-cache";
import { noteUserCreated, withSignInScope } from "./auth-observed";
import { resolveBaseUrl, safeParseUrl } from "./base-url";
import {
	buildGenericOAuthEntry,
	type GenericOAuthEntry,
	getAuthConfig as getAuthConfigFromEnv,
	getEnabledLoginProviderConfigs,
	resolveLoginProviderCredentials,
	resolveRequestOrganizationId,
} from "./config";
import {
	logUnhandledAuthEndpointError,
	withAuthRequestScope,
} from "./endpoint-error-log";
import { withGenericOAuthRoutes } from "./generic-oauth-routes";
import { memberRolePlugin, recordMemberDeparture } from "./member-roles";
import { bindOAuthOrganization } from "./oauth-organization-context";
import { workspaceDeletionPlugin } from "./organization-delete";
import { findExistingPersonalOrg } from "./personal-org-provisioning";
import { resolveSession } from "./resolve-session";
import { persistLoginChatIdentity } from "./subject-identities";
import { AUTH_CLIENT_IP_HEADER, authAbuseProtection, authRateLimitStorage, withTrustedAuthIP } from "./abuse-protection";
import { accountDeletionPlugin } from "./account-delete";
import { accountSecurity } from "./account-security";
import { isSsoCallbackPath, isSsoProviderId } from "./sso/access";
import { companySignIn } from "./sso/login";
import { ssoSessionGuard } from "./sso/session-guard";
import { DISABLED_SSO_PATHS, guardProviderMutation, ssoSetup } from "./sso/setup";

/** SPA page the magic-link email opens; it forwards to verify on click. */
const MAGIC_LINK_CONFIRM_PATH = "/auth/magic-link";

/**
 * A sign-in lasts 30 days and slides forward at most daily while in use.
 * An installed phone app keeps its own cookies apart from the browser, so a
 * short window means signing in again after any idle week.
 */
export const SESSION_LIFETIME_SECONDS = 60 * 60 * 24 * 30;

function gravatarUrl(email: string): string {
	const hash = createHash("md5")
		.update(email.trim().toLowerCase())
		.digest("hex");
	return `https://www.gravatar.com/avatar/${hash}?d=retro&s=256`;
}

/**
 * Where a new user was headed when they signed up: the email sign-up body, the
 * magic-link verify query, or the social callback's parsed OAuth state.
 */
async function signupCallbackUrl(
	context: { body?: unknown; query?: unknown } | null | undefined,
): Promise<string | null> {
	for (const source of [context?.body, context?.query]) {
		const value = (source as { callbackURL?: unknown } | undefined)?.callbackURL;
		if (typeof value === "string" && value) return value;
	}
	try {
		const state = await getOAuthState();
		return typeof state?.callbackURL === "string" ? state.callbackURL : null;
	} catch {
		// Not inside a Better Auth request (no OAuth state to read).
		return null;
	}
}

// This cache contains only Better Auth wiring and provider configuration. It is
// never consulted for session validity, organization membership, role,
// slug/visibility, or owner resolution; those decisions read PostgreSQL at
// the authorization boundary.
const authCache = new TtlCache<ReturnType<typeof betterAuth>>(60_000);

/**
 * Drop every cached betterAuth instance. Production never needs this (env is
 * stable per-process), but integration tests that flip env vars like
 * LOBU_SINGLE_USER between cases must bust the cache, or a stale instance
 * built under the previous env serves the request and the hook closures
 * read the wrong flag.
 */
export function clearAuthCacheForTests(): void {
	authCache.clear();
}

/**
 * Create a better-auth instance with all plugins configured.
 *
 * OAuth providers are dynamically loaded from connector_definitions where login_enabled=true.
 * This allows enabling/disabling login providers via the admin UI without code changes.
 */
// Return type is annotated explicitly rather than inferred: the inferred
// `betterAuth({...})` instance type inlines
// a reference to better-auth's bundled `zod/v4/core`, which is non-portable in
// a clean (Docker) install layout and trips TS2742 during `tsc --noEmit`.
export async function createAuth(
	env: Env,
	request?: Request,
	options: { cache?: boolean } = {},
): Promise<ReturnType<typeof betterAuth>> {
	const organizationId = (await resolveRequestOrganizationId(request)) ?? null;
	const cacheKey = organizationId ?? "__system__";
	const cached = options.cache === false ? undefined : authCache.get(cacheKey);
	if (cached) {
		return cached;
	}
	const authConfig = await getAuthConfigFromEnv(env, {
		organizationId,
		request,
	});
	const runtimeNodeEnv = env.NODE_ENV || process.env.NODE_ENV || "development";

	const providerRows = await getEnabledLoginProviderConfigs(organizationId);

	// Build login providers from enabled connectors. Two routes, chosen purely by
	// what the connector declares — core stays provider-name-free:
	//   • Self-describing (declares its OIDC authorize/token/userinfo endpoints) →
	//     Better Auth's provider-agnostic `genericOAuth` plugin. This is the path
	//     for any provider Better Auth has no built-in for (e.g. Slack).
	//   • Otherwise → the built-in `socialProviders` map, where Better Auth owns
	//     the endpoints by provider id (google, github, …).
	const socialProviders: Record<
		string,
		{
			clientId: string;
			clientSecret: string;
			scope: string[];
			disableDefaultScope: true;
			redirectURI?: string;
			mapProfileToUser?: (profile: { name?: string; email?: string }) => { name?: string };
		}
	> = {};
	const genericOAuthConfigs: GenericOAuthEntry[] = [];

	for (const row of providerRows) {
		const provider = row.provider;
		const credentials = await resolveLoginProviderCredentials({
			env,
			config: row,
			organizationId,
		});
		const clientId = credentials.clientId ?? "";
		const clientSecret = credentials.clientSecret ?? "";

		if (!clientId || !clientSecret) continue;

		// Self-describing connector → generic-oauth route. The builder threads the
		// non-OIDC knobs (PKCE, token-endpoint auth method, extra auth params) so
		// providers that need them can actually complete sign-in.
		const genericEntry = buildGenericOAuthEntry(row, clientId, clientSecret);
		if (genericEntry) {
			if (genericOAuthConfigs.some((c) => c.providerId === provider)) continue;
			genericOAuthConfigs.push(genericEntry);
			continue;
		}

		if (socialProviders[provider]) continue;

		// Pass the connector-declared login scopes directly to Better Auth.
		// Library defaults must not silently broaden the connector's permissions.
		socialProviders[provider] = {
			clientId,
			clientSecret,
			scope: row.loginScopes,
			disableDefaultScope: true,
			...(getBuiltinProviderConfig(provider)?.sharedLoginCallback ? {
				redirectURI: getSharedOAuthCallbackUrl(resolveBaseUrl({ request })),
			} : {}),
		};
	}

	// Lobu's iPhone app shows Apple's own sign-in sheet and sends the ID token it
	// gets. Better Auth checks that token against Apple's keys and this bundle ID.
	// There is no redirect, so there is no client secret either.
	if (env.APPLE_APP_BUNDLE_ID) {
		socialProviders.apple = {
			clientId: env.APPLE_APP_BUNDLE_ID,
			clientSecret: "",
			scope: [],
			disableDefaultScope: true,
		};
	}

	const trustedOriginSet = new Set<string>([
		"http://localhost:4821",
		"http://localhost:3000",
		"http://localhost:5173",
		"http://127.0.0.1:4821",
		"http://127.0.0.1:3000",
		"http://127.0.0.1:5173",
	]);

	// In development, trust localhost on the configured port
	if (runtimeNodeEnv === "development") {
		const port = process.env.PORT || "8787";
		trustedOriginSet.add(`http://localhost:${port}`);
		trustedOriginSet.add(`http://127.0.0.1:${port}`);
	}
	const addTrustedOriginVariants = (rawUrl?: string) => {
		const parsed = safeParseUrl(rawUrl);
		if (!parsed) return;
		trustedOriginSet.add(parsed.origin);

		// Support frontends served on the default port for the same hostname
		// when BASE_URL includes explicit ports (e.g. :8787/:4822).
		if (parsed.port) {
			trustedOriginSet.add(`${parsed.protocol}//${parsed.hostname}`);
		}
	};
	addTrustedOriginVariants(getConfiguredPublicOrigin());
	// Also trust the baseURL (resolves from PUBLIC_GATEWAY_URL, forwarded headers, or request URL)
	addTrustedOriginVariants(resolveBaseUrl({ request }));

	// When AUTH_COOKIE_DOMAIN is set (e.g. ".lobu.ai"), trust all subdomains so
	// session cookies travel across {org}.lobu.ai → lobu.ai cross-origin requests.
	// Normalize via normalizeHost so IDN/uppercase/trailing-dot variants of the
	// env value cannot silently mismatch the ASCII-lowercased origin BetterAuth
	// sees from the browser.
	const normalizedCookieZone = normalizeHost(process.env.AUTH_COOKIE_DOMAIN);
	if (normalizedCookieZone) {
		trustedOriginSet.add(`https://*.${normalizedCookieZone}`);
		trustedOriginSet.add(`https://${normalizedCookieZone}`);
	}

	// Plugin hooks that need a fully authenticated session call back into this
	// instance's API (see `workspaceDeletionPlugin`); it is bound once built.
	let sessionApi: { api: { getSession: (opts: { headers: Headers }) => Promise<any> } } | null =
		null;
	// `ssoSessionGuard` keeps a company sign-in to its own workspace on these.
	const resolveRequestSession = (headers: Headers) =>
		sessionApi
			? resolveSession(sessionApi, headers, { workspaceScoped: true })
			: Promise.resolve(null);

	const auth = betterAuth({
		...(env.BETTER_AUTH_SECRET ? { secret: env.BETTER_AUTH_SECRET } : {}),
		// Pass the adapter explicitly so the patched @better-auth/kysely-adapter is
		// used in isolated component installs too. The patch makes its schema
		// search-path query return JSON: the server's postgres.js client runs with
		// `fetch_types: false`, which leaves the stock `text[]` result unparsed.
		database: kyselyAdapter(new Kysely({ dialect: getAuthDialect() }), {
			type: "postgres",
			transaction: true,
		}),
		baseURL: resolveBaseUrl({ request }),
		basePath: "/api/auth",
		disabledPaths: ["/two-factor/send-otp", "/two-factor/verify-otp", ...DISABLED_SSO_PATHS],

		emailAndPassword: {
			enabled: authConfig.emailPassword,
			requireEmailVerification: false,
			sendResetPassword: async ({ user, url }) => {
				// Carve-out: the synthetic install_operator user (auto-provisioned
				// at boot) authenticates with ENCRYPTION_KEY and uses a synthetic
				// install@<hostname> email that doesn't deliver. Refuse password
				// reset for it so an accidental "forgot password" can't replace
				// the operator's credential. See docs/plans/install-operator-bootstrap.md.
				const sql = getDb();
				const rows = (await sql`
					SELECT principal_kind FROM "user"
					 WHERE id = ${user.id} LIMIT 1
				`) as unknown as Array<{ principal_kind: string }>;
				if (rows[0]?.principal_kind === "install_operator") {
					throw new APIError("FORBIDDEN", {
						code: "PASSWORD_RESET_NOT_ALLOWED_FOR_INSTALL_OPERATOR",
						message:
							"Password reset is not available for the install operator. Use the install's ENCRYPTION_KEY to sign in.",
					});
				}
				await sendTransactionalEmail({
					env,
					to: user.email,
					category: "auth",
					subject: passwordResetSubject,
					react: <PasswordResetEmail url={url} />,
				});
			},
		},

		// OAuth providers - dynamically loaded from connector_definitions
		// Tokens are reusable for both login AND connectors
		socialProviders,

		user: {
			additionalFields: {
				// Declared so the where-clause in the single-user guard
				// below resolves through BA's adapter. DB column has
				// `NOT NULL DEFAULT 'human'` (db/migrations/...principal_kind.sql),
				// so `input: false` lets the default fill in on signup.
				principalKind: {
					type: "string",
					fieldName: "principal_kind",
					input: false,
					returned: false,
					required: false,
				},
				// Surface `username` in the session payload. The SPA derives a
				// user's home org from session.user.username (personalOrgSlug) to
				// route them straight to /$owner — without this it's absent from
				// the session, so routing falls back to the (slow) /api/organizations
				// fetch on every cold load. `input: false`: it's set server-side by
				// the personal-org provisioner, never by client signup input.
				username: {
					type: "string",
					fieldName: "username",
					input: false,
					returned: true,
					required: false,
				},
			},
		},

		account: {
			accountLinking: {
				enabled: true,
				// A signed-in human can prove a separate work identity without losing
				// their Lobu memberships. Better Auth's explicit link flow verifies
				// provider ownership and refuses accounts owned by another user.
				allowDifferentEmails: true,
				// Trust only the social providers that are actually configured for this org.
				// Keep core auth connector-agnostic: provider trust should be data-driven from
				// enabled login providers, not hardcoded per connector/provider in app code.
				// Apple is left out: it says when it has not verified an address, and an
				// unverified one must not open the account that already uses it.
				trustedProviders: [
					...Object.keys(socialProviders).filter((id) => id !== "apple"),
					...genericOAuthConfigs.map((c) => c.providerId),
				],
				updateUserInfoOnLink: true,
			},
		},

		// Session configuration
		session: {
			expiresIn: SESSION_LIFETIME_SECONDS,
			updateAge: 60 * 60 * 24, // Update session daily
		},

		// Plugins
		plugins: [
			authAbuseProtection(env),
			// Company sign-in (SAML or OIDC), one provider per workspace. The guard
			// comes before every plugin whose endpoints it limits.
			ssoSessionGuard(resolveRequestSession),
			ssoSetup(resolveRequestSession),
			companySignIn(guardProviderMutation),
			// Self-describing login providers (Slack, …) that Better Auth has no
			// built-in for. Same library + same downstream as `socialProviders`
			// (account rows → the account.create hook → connector provisioning +
			// identity ingest), only the provider config comes from the connector
			// declaration instead of Better Auth's built-in registry.
			...(genericOAuthConfigs.length > 0
				? [genericOAuth({ config: genericOAuthConfigs.map((config) => ({
					...config,
					redirectURI: `${resolveBaseUrl({ request })}/api/auth/oauth2/callback/${encodeURIComponent(config.providerId)}`,
				})) })]
				: []),
			// Accept the Better Auth session token as Authorization: Bearer too.
			// Used by the macOS menu bar and the CLI's `local` context — both hold
			// a session token minted via POST /api/local-init and prefer
			// bearer headers to managing a cookie jar. Cookie auth still works
			// for browser SPAs unchanged.
			bearer(),
			// `POST /organization/delete` hides and stops the workspace and keeps its
			// rows (`organization-delete.ts`). Better Auth's own synchronous cascade
			// is disabled so it can never run.
			workspaceDeletionPlugin(resolveRequestSession),
			// After the deletion guard, so a deleting workspace refuses role
			// changes first.
			memberRolePlugin(resolveRequestSession),
			// Organization plugin with teams support
			organization({
				allowUserToCreateOrganization: true,
				creatorRole: "owner",
				disableOrganizationDeletion: true,
				// Declared so `guardProviderMutation` can read it in the SSO
				// plugin's transaction. Better Auth never writes or returns it.
				schema: { organization: { additionalFields: {
					ssoRequiredAt: { type: "date", required: false, input: false, returned: false },
				} } },
				organizationHooks: {
					// If a user manually creates a private org while they have no
					// personal-org marker yet, tag it as their personal one. Without
					// this, `personal_org_for_user_id` only gets set by the
					// auto-provisioner in `databaseHooks.user.create.after` — anyone
					// whose auto-provisioned org was deleted, or who manually created
					// their first org via the UI, ends up with NULL `workerOrgIds`
					// in the device-worker auth middleware (index.ts:602-607), so
					// their personal worker gets a 403 on every poll.
					afterCreateOrganization: async ({ organization: org, user }) => {
						// The org row is already committed when this hook fires. Audit
						// first so the creation trail survives a personal-org marker
						// failure below. `user` IS the acting session user (creator).
						recordWorkspaceChangeEvent({
							organizationId: org.id,
							resourceKind: "organization",
							resourceId: org.id,
							op: "created",
							summary: `Organization "${org.name}" created`,
							state: {
								id: org.id,
								name: org.name,
								slug: org.slug,
								visibility: org.visibility ?? null,
							},
							changedFields: ["id", "name", "slug", "visibility"],
							actorSource: "ui",
							createdBy: user.id,
						});
						try {
							if (org.visibility !== "private") return;
							const sql = getDb();
							const existing = await findExistingPersonalOrg(user.id, sql);
							if (existing) return;
							await sql`
								UPDATE "organization"
								SET metadata = jsonb_set(
									COALESCE(metadata::jsonb, '{}'::jsonb),
									'{personal_org_for_user_id}',
									to_jsonb(${user.id}::text)
								)::text
								WHERE id = ${org.id}
							`;
						} catch (err) {
							console.error(
								"[Auth] Failed to mark created org as personal:",
								err,
							);
						}
					},
					// Name, slug, logo and metadata edits go through Better Auth's
					// update endpoint. `user` is the acting session user. Visibility has
					// its own route, which audits inside the same transaction.
					afterUpdateOrganization: async ({ organization: org, user }) => {
						if (!org) return;
						recordWorkspaceChangeEvent({
							organizationId: org.id,
							resourceKind: "organization",
							resourceId: org.id,
							op: "updated",
							summary: `Organization "${org.name}" updated`,
							state: {
								id: org.id,
								name: org.name,
								slug: org.slug,
								visibility: org.visibility ?? null,
							},
							actorSource: "ui",
							createdBy: user.id,
						});
					},
					afterAddMember: async ({ member, user, organization: org }) => {
						// The member row is already committed when this hook fires.
						// Emit the audit trail BEFORE the fallible $member projection so
						// a projection failure cannot suppress the durable audit row.
						// Better Auth does not expose the acting session user here —
						// `user` is the added member (the subject), not the actor — so
						// createdBy stays null rather than misattributing.
						recordWorkspaceChangeEvent({
							organizationId: org.id,
							resourceKind: "member",
							resourceId: member.id,
							op: "created",
							summary: `Member "${user.name || 'a member'}" added`,
							state: {
								id: member.id,
								user_id: user.id,
								role: member.role,
							},
							changedFields: ["user_id", "role"],
							actorSource: "ui",
							hasLifecycleEvent: true,
						});
						try {
							await ensureMemberEntity({
								organizationId: org.id,
								userId: user.id,
								name: user.name || user.email,
								email: user.email,
								image: user.image ?? undefined,
								role: member.role,
							});
						} catch (err) {
							// A swallow here is how projection drift enters: the member
							// row commits but its $member + auth:signup claim doesn't, so
							// the authz gate hides every enforced channel from them.
							// The hourly member-claim-drift job repairs it. Log structured
							// so what it cannot repair has a greppable cause; the hook
							// still can't throw (that would fail the whole add-member
							// request).
							logger.error(
								{
									err,
									event: "member_claim_drift",
									hook: "afterAddMember",
									organizationId: org.id,
									userId: user.id,
								},
								"[Auth] Failed to create $member entity after addMember",
							);
						}
						// Outside the try: this row activates subscribed Automations, and
						// the member was added whether or not the projection worked.
						recordLifecycleEvent({
							organizationId: org.id,
							entityType: "member",
							op: "created",
							entityId: member.id,
							summary: `Member "${user.name || 'a member'}" added`,
							extra: { user_id: user.id, role: member.role },
							matchFields: { actor_source: "ui" },
						});
					},
					afterAcceptInvitation: async ({
						invitation,
						member,
						user,
						organization: org,
					}) => {
						// The accepted member row is already committed. Audit first so
						// the acceptance is never lost to a projection failure. `user`
						// IS the actor here — the invitee accepting their own invite.
						// Better Auth retains the invitation and updates its status to
						// 'accepted', so record that transition faithfully.
						recordWorkspaceChangeEvent({
							organizationId: org.id,
							resourceKind: "invitation",
							resourceId: invitation.id,
							op: "updated",
							summary: "Invitation accepted",
							state: {
								id: invitation.id,
								role: invitation.role,
								status: invitation.status ?? "accepted",
							},
							changedFields: ["status"],
							actorSource: "ui",
							createdBy: user.id,
						});
						recordWorkspaceChangeEvent({
							organizationId: org.id,
							resourceKind: "member",
							resourceId: member.id,
							op: "created",
							summary: `Member "${user.name || 'a member'}" joined`,
							state: {
								id: member.id,
								user_id: user.id,
								role: member.role,
							},
							changedFields: ["user_id", "role"],
							actorSource: "ui",
							createdBy: user.id,
						});
						try {
							// Update existing invited entity to active, or create if missing
							await updateMemberEntityStatus(org.id, user.email, "active");
							await ensureMemberEntity({
								organizationId: org.id,
								userId: user.id,
								name: user.name || user.email,
								email: user.email,
								image: user.image ?? undefined,
								role: member.role,
								status: "active",
							});
						} catch (err) {
							// See afterAddMember: a swallow here leaves the accepted
							// member without a resolvable claim → enforced channels
							// hidden. Use the same fields as the other drift-prone hooks.
							logger.error(
								{
									err,
									event: "member_claim_drift",
									hook: "afterAcceptInvitation",
									organizationId: org.id,
									userId: user.id,
								},
								"[Auth] Failed to update $member entity after acceptInvitation",
							);
						}
					},
					afterRemoveMember: async ({ member, user, organization: org }) => {
						await recordMemberDeparture(org.id, member.id, user);
					},
					afterCreateInvitation: async ({
						invitation,
						inviter,
						organization: org,
					}) => {
						// The invitation row is already committed. Audit first so an
						// invitee-placeholder projection failure cannot lose the trail.
						// `inviter` IS the acting session user.
						recordWorkspaceChangeEvent({
							organizationId: org.id,
							resourceKind: "invitation",
							resourceId: invitation.id,
							op: "created",
							summary: "Invitation sent",
							state: {
								id: invitation.id,
								role: invitation.role,
								status: invitation.status ?? "pending",
							},
							changedFields: ["role", "status"],
							actorSource: "ui",
							createdBy: inviter.id,
						});
						try {
							// Create the invitee's placeholder $member keyed on the
							// INVITED email. Attribute authorship to the inviter via
							// `createdByUserId`, but do NOT pass `userId`: that would write
							// `auth_user_id = <inviter>` (source `auth:signup`) onto the
							// entity resolved BY the invitee's email, and the authz gate
							// resolves a logged-in user to their $member via exactly that
							// claim — so the inviter would resolve to, and inherit the
							// channel visibility of, the invitee. A pending invitee has no
							// signed-in identity; their real auth_user_id is minted when
							// they accept and sign in.
							await ensureMemberEntity({
								organizationId: org.id,
								createdByUserId: inviter.id,
								name: invitation.email,
								email: invitation.email,
								role: invitation.role,
								status: "invited",
							});
						} catch (err) {
							console.error(
								"[Auth] Failed to create $member entity after createInvitation:",
								err,
							);
						}
					},
					afterCancelInvitation: async ({
						invitation,
						cancelledBy,
						organization: org,
					}) => {
						// Cancellation is already committed. Audit first. Better Auth
						// RETAINS the invitation row and flips its status to 'canceled'
						// (it does not delete), so record that transition faithfully
						// instead of a phantom delete.
						recordWorkspaceChangeEvent({
							organizationId: org.id,
							resourceKind: "invitation",
							resourceId: invitation.id,
							op: "updated",
							summary: "Invitation cancelled",
							state: {
								id: invitation.id,
								status: invitation.status ?? "canceled",
							},
							changedFields: ["status"],
							actorSource: "ui",
							createdBy: cancelledBy.id,
						});
						try {
							await deleteInviteeEntity(org.id, invitation.email);
						} catch (err) {
							console.error(
								"[Auth] Failed to delete $member entity after cancelInvitation:",
								err,
							);
						}
					},
					afterRejectInvitation: async ({ invitation, user, organization: org }) => {
						// Rejection is already committed. Audit first. Better Auth
						// RETAINS the invitation row and flips its status to 'rejected'
						// (it does not delete), so record that transition faithfully
						// instead of a phantom delete.
						recordWorkspaceChangeEvent({
							organizationId: org.id,
							resourceKind: "invitation",
							resourceId: invitation.id,
							op: "updated",
							summary: "Invitation rejected",
							state: {
								id: invitation.id,
								status: invitation.status ?? "rejected",
							},
							changedFields: ["status"],
							actorSource: "ui",
							createdBy: user.id,
						});
						try {
							await deleteInviteeEntity(org.id, invitation.email);
						} catch (err) {
							console.error(
								"[Auth] Failed to delete $member entity after rejectInvitation:",
								err,
							);
						}
					},
				},
				sendInvitationEmail: async (data, request) => {
					const orgId = data.organization.id;
					const orgName = data.organization.name;
					const email = data.email;
					const inviterName = data.inviter?.user?.name ?? undefined;

					try {
						const baseUrl = resolveBaseUrl({ request });
						const acceptUrl = `${baseUrl}/auth/accept-invitation?invitationId=${data.id}`;
						await sendTransactionalEmail({
							env,
							to: email,
							category: "invite",
							subject: invitationSubject({ inviterName, orgName }),
							react: (
								<InvitationEmail
									inviterName={inviterName}
									orgName={orgName}
									acceptUrl={acceptUrl}
								/>
							),
						});
					} catch (err) {
						console.error("[Auth] Failed to send invitation email:", err);
					}

					// Also send in-app notification if user already exists
					try {
						const sql = getDb();
						const userRows = await sql<{ id: string }>`
              SELECT id FROM "user" WHERE email = ${email} LIMIT 1
            `;
						const userId = userRows[0]?.id;
						if (userId) {
							await notifyInvitationReceived({
								orgId,
								userId,
								orgName,
								inviterName,
								invitationId: data.id,
							});
						}
					} catch (err) {
						console.error(
							"[Auth] Failed to send invitation notification:",
							err,
						);
					}
				},
			}),

			// Magic link authentication
			magicLink({
				sendMagicLink: async ({ email, url: verifyUrl }) => {
					// Carve-out: refuse magic-link for the synthetic install_operator
					// row. Its synthetic install@<hostname> email is non-deliverable
					// and admitting a magic-link would let any caller who can guess
					// the hostname mint an operator session via the email channel,
					// bypassing the ENCRYPTION_KEY guard. See
					// docs/plans/install-operator-bootstrap.md. Better Auth passes the
					// address as typed but resolves it lowercased when the link opens.
					const sql = getDb();
					const rows = (await sql`
						SELECT principal_kind FROM "user"
						 WHERE email = ${email.toLowerCase()} LIMIT 1
					`) as unknown as Array<{ principal_kind: string }>;
					if (rows[0]?.principal_kind === "install_operator") {
						throw new APIError("FORBIDDEN", {
							code: "MAGIC_LINK_NOT_ALLOWED_FOR_INSTALL_OPERATOR",
							message:
								"Magic link is not available for the install operator. Use the install's ENCRYPTION_KEY to sign in.",
						});
					}

					// Email the confirm page, never Better Auth's verify URL: verify
					// consumes the single-use token and sets a session cookie on the
					// first GET, so a link-preview crawler or mail scanner that opens
					// the link burns it and walks away signed in as the recipient. The
					// page (owletto src/app/auth/magic-link.tsx) carries the same query
					// and navigates to verify only when the person clicks Continue.
					const confirmUrl = new URL(verifyUrl);
					confirmUrl.pathname = MAGIC_LINK_CONFIRM_PATH;
					const url = confirmUrl.toString();

					if ((!env.CLOUDFLARE_EMAIL_API_TOKEN || !env.CLOUDFLARE_EMAIL_ACCOUNT_ID) && runtimeNodeEnv !== "production") {
						console.info(
							{ email, url },
							"[Auth] Development magic link generated (CLOUDFLARE_EMAIL_API_TOKEN not configured)",
						);
						throw new Error(
							"Magic-link email delivery is not configured (CLOUDFLARE_EMAIL_API_TOKEN missing). Check server logs for the generated link.",
						);
					}
					// A magic link whose callbackURL targets the device consent page
					// is an agent/app authorization request (POST /oauth/device/email),
					// not a routine login — frame the email accordingly so the user
					// doesn't grant third-party access thinking they're just signing in.
					let isAuthorizeRequest = false;
					try {
						const callbackUrl =
							new URL(url).searchParams.get("callbackURL") ?? "";
						isAuthorizeRequest =
							decodeURIComponent(callbackUrl).includes("/oauth/device");
					} catch {
						isAuthorizeRequest = false;
					}
					await sendTransactionalEmail({
						env,
						to: email,
						category: "auth",
						subject: isAuthorizeRequest
							? authorizeAppSubject
							: magicLinkSubject,
						react: (
							<MagicLinkEmail
								url={url}
								mode={isAuthorizeRequest ? "authorize" : "sign-in"}
							/>
						),
					});
				},
				expiresIn: 60 * 15, // 15 minutes — time box for the link
				// Single-use is enforced by better-auth: the token is consumed
				// atomically on the first verify GET. That is why the email links
				// to the confirm page above rather than to verify. `allowedAttempts`
				// is not honored in this better-auth version — do not re-add it.
			}),

			// Phone number authentication via WhatsApp
			phoneNumber({
				sendOTP: async ({ phoneNumber: phone, code }) => {
					if (!env.TWILIO_SID || !env.TWILIO_TOKEN) {
						console.warn("[Auth] Twilio not configured, skipping WhatsApp OTP");
						return;
					}
					// Use Twilio REST API directly to avoid dependency
					const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_SID}/Messages.json`;
					const auth = Buffer.from(
						`${env.TWILIO_SID}:${env.TWILIO_TOKEN}`,
					).toString("base64");

					const response = await fetch(twilioUrl, {
						method: "POST",
						headers: {
							Authorization: `Basic ${auth}`,
							"Content-Type": "application/x-www-form-urlencoded",
						},
						body: new URLSearchParams({
							From: `whatsapp:${env.TWILIO_WHATSAPP_NUMBER}`,
							To: `whatsapp:${phone}`,
							Body: `Your Lobu verification code: ${code}`,
						}),
					});

					if (!response.ok) {
						const error = await response.text();
						console.error("[Auth] Twilio error:", error);
						throw new Error("Failed to send verification code");
					}
				},
				otpLength: 6,
				expiresIn: 60 * 5, // 5 minutes
			}),
			// WebAuthn / passkey support. Especially useful in local-mode
			// (LOBU_SINGLE_USER=1) where Touch ID / Face ID is a much cleaner
			// auth than "remember the password you typed at /sign-up." Default
			// `requireSession: true` for registration means the operator
			// signs up with email+password first, then enrolls a passkey from
			// settings (or a post-signup prompt). Sign-in then offers
			// "Sign in with passkey" as a one-tap biometric option.
			//
			// rpID = the hostname WebAuthn binds the credential to. Pulled
			// from PUBLIC_GATEWAY_URL (env), NOT from resolveBaseUrl(request) —
			// resolveBaseUrl reflects the request that happened to construct
			// this BA instance, and createAuth() is cached for 60s, so a
			// request from one host could freeze the rpID for the next host's
			// request. PUBLIC_GATEWAY_URL is stable per-deployment.
			//
			// origin defaults to the request Origin header — handled by the
			// plugin itself when we pass `null`. That keeps WebAuthn-side
			// origin verification accurate for Vite dev (SPA on a different
			// port than the API) and prod.
			passkey({
				rpID: (() => {
					const origin = getConfiguredPublicOrigin();
					if (origin) {
						try {
							const host = new URL(origin).hostname;
							if (host) return host;
						} catch {
							/* fallthrough to default */
						}
					}
					return "localhost";
				})(),
				rpName: "Lobu",
				origin: null,
			}),
			accountSecurity(),
			accountDeletionPlugin(),
		],

		databaseHooks: {
			verification: {
				create: {
					before: async (verification, context) => ({
						data: { ...verification, value: bindOAuthOrganization(verification, organizationId, context) },
					}),
				},
			},
			user: {
				update: {
					// Better Auth saves an empty name when a linked login sends none, which
					// Apple does after the first time. The account keeps the name it has.
					before: async (user) => ({ data: user.name === "" ? { name: undefined } : {} }),
				},
				create: {
					before: async (user, ctx) => {
						// Single-user-mode chokepoint. The URL filter in index.ts
						// blocks /api/auth/sign-up/*, but Better Auth also creates
						// users on magic-link verify and OAuth callbacks; this hook
						// fires before every user INSERT.
						if (env.LOBU_SINGLE_USER === "1") {
							// Exclude the synthetic install_operator row
							// (auto-provisioned by ensureInstallOperator) so the
							// first human signup still proceeds. See
							// docs/plans/install-operator-bootstrap.md.
							const existing =
								await ctx!.context.internalAdapter.countTotalUsers([
									{
										field: "principalKind",
										operator: "ne",
										value: "install_operator",
									},
								]);
							if (existing > 0) {
								throw new APIError("FORBIDDEN", {
									code: "SIGN_UP_DISABLED_IN_SINGLE_USER_MODE",
									message:
										"This install allows exactly one user; sign in to the existing account instead.",
								});
							}
						}
						// Apple sends the name only the first time somebody signs in.
						const name = user.name || user.email?.split("@")[0] || "";
						if (!user.image && user.email) {
							return { data: { ...user, name, image: gravatarUrl(user.email) } };
						}
						return { data: { ...user, name } };
					},
					after: async (user, context) => {
						let personalOrgId: string | null = null;
						let personalOrgSlug: string | null = null;
						try {
							const { ensurePersonalOrganization } = await import(
								"./personal-org-provisioning"
							);
							const result = await ensurePersonalOrganization({
								id: user.id,
								email: user.email,
								name: user.name,
								username:
									(user as { username?: string | null }).username ?? null,
							});
							personalOrgId = result.organizationId;
							personalOrgSlug = result.slug;
							if (result.created) {
								console.log(
									`[Auth] Provisioned personal org ${result.slug} for user ${user.id}`,
								);
							}
						} catch (error) {
							console.error("[Auth] Failed to provision personal org:", error);
						}
						noteUserCreated(user.id, personalOrgId);
						// Their company brought them in, and the welcome email is about a
						// personal workspace that company sign-in does not open.
						if (isSsoCallbackPath(context?.path)) return;

						if ((!env.CLOUDFLARE_EMAIL_API_TOKEN || !env.CLOUDFLARE_EMAIL_ACCOUNT_ID) && runtimeNodeEnv !== "production") {
							console.info(
								{ email: user.email },
								"[Auth] Development signup welcome email skipped (CLOUDFLARE_EMAIL_API_TOKEN not configured)",
							);
							return;
						}
						// Fire-and-forget: the welcome email hits an external API
						// (Cloudflare Email Sending). Better Auth awaits user.create.after before
						// completing signup, so awaiting the send blocks the signup
						// response on an external HTTP call. On a busy single node that
						// blocked request contends with the SPA's immediate
						// /api/organizations fetch — observed pushing it to multi-second
						// latency right after signup. The email is non-critical; send it
						// in the background. (appUrl is resolved synchronously here, before
						// the request context is torn down.)
						const appUrl = resolveBaseUrl({
							request: context?.request ?? undefined,
						});
						const assistant = signupAssistantFromCallback(
							await signupCallbackUrl(context),
							appUrl,
						);
						void sendTransactionalEmail({
							env,
							to: user.email,
							category: "auth",
							subject: welcomeSubject,
							react: (
								<WelcomeEmail
									name={user.name}
									appUrl={appUrl}
									workspaceSlug={personalOrgSlug}
									assistant={assistant}
								/>
							),
						}).catch((error) => {
							console.error(
								"[Auth] Failed to send signup welcome email:",
								error,
							);
						});
					},
				},
			},
			account: {
				create: {
					before: async (account, ctx) => {
						// Carve-out: refuse OAuth account-linking onto the synthetic
						// install_operator user. The operator authenticates via
						// ENCRYPTION_KEY; admitting social-login linking would pin a
						// real human identity onto the operator row, which is exactly
						// the fork between "the install" and "a person" the
						// principal_kind discriminator exists to prevent. Allow the
						// `credential` provider so ensureInstallOperator can write the
						// password-hash row at boot. See
						// docs/plans/install-operator-bootstrap.md.
						if (account.providerId !== "credential") {
							const linkedUser =
								await ctx!.context.internalAdapter.findUserById(account.userId);
							const principalKind = (
								linkedUser as { principalKind?: string } | null
							)?.principalKind;
							if (principalKind === "install_operator") {
								throw new APIError("FORBIDDEN", {
									code: "ACCOUNT_LINKING_NOT_ALLOWED_FOR_INSTALL_OPERATOR",
									message:
										"Cannot link a social account to the install operator. Sign up as a real user first.",
								});
							}
						}
						return { data: account };
					},
					after: async (account, context) => {
						if (isSsoProviderId(account.providerId)) return;
						const accountSummary = {
							id: account.id,
							userId: account.userId,
							providerId: account.providerId,
							accessToken: (account as Record<string, unknown>).accessToken as
								| string
								| null,
							scope: (account as Record<string, unknown>).scope as
								| string
								| null,
							accountId: (account as Record<string, unknown>).accountId as
								| string
								| null,
							idToken: (account as Record<string, unknown>).idToken as
								| string
								| null,
						};
						try {
							const { provisionConnectorFromSocialLogin } = await import(
								"./social-login-provisioning"
							);
							await provisionConnectorFromSocialLogin({
								env,
								organizationId,
								request: context?.request ?? undefined,
								account: accountSummary,
							});
						} catch (error) {
							console.error(
								"[Auth] Failed to auto-provision connector from social login:",
								error,
							);
						}
						// Chat sign-in (Slack, Google, …): collapse the platform member onto
						// this $member by stamping the provider's chat identity. Which
						// providers qualify comes from the registry. Fire-and-forget.
						void persistLoginChatIdentity(accountSummary);
					},
				},
				update: {
					after: async (account, context) => {
						if (isSsoProviderId(account.providerId)) return;
						const accountSummary = {
							id: account.id,
							userId: account.userId,
							providerId: account.providerId,
							accessToken: (account as Record<string, unknown>).accessToken as
								| string
								| null,
							scope: (account as Record<string, unknown>).scope as
								| string
								| null,
							accountId: (account as Record<string, unknown>).accountId as
								| string
								| null,
							idToken: (account as Record<string, unknown>).idToken as
								| string
								| null,
						};
						try {
							const { provisionConnectorFromSocialLogin } = await import(
								"./social-login-provisioning"
							);
							await provisionConnectorFromSocialLogin({
								env,
								organizationId,
								request: context?.request ?? undefined,
								account: accountSummary,
							});
						} catch (error) {
							console.error(
								"[Auth] Failed to refresh connector provisioning from social login:",
								error,
							);
						}
						// Re-link / token refresh: keep the chat identity stamped.
						void persistLoginChatIdentity(accountSummary);
					},
				},
			},
		},

		// Abuse guard for the email-emitting endpoints: Better Auth's built-in
		// special rules only cap short bursts (sign-in 3/10s, password reset
		// 3/60s), so a single IP could still trigger hundreds of transactional
		// emails per hour. These hourly per-IP caps replace the built-in rule
		// for the matched path: magic links match the 10/hour device-email
		// precedent, password reset is tighter, invites stay generous for real
		// onboarding (callers are already authenticated humans). Only paths
		// this config actually serves are listed — there is no email
		// verification sender, so /send-verification-email 400s before it can
		// send. Atomic shared counters enforce these limits across replicas;
		// auth rejects unavailable storage rather than admitting local fallback.
		rateLimit: {
			customStorage: authRateLimitStorage(env.BETTER_AUTH_SECRET || "local-auth-rate-limit"),
			customRules: {
				"/sign-in/magic-link": { window: 3600, max: 10 },
				"/request-password-reset": { window: 3600, max: 5 },
				"/organization/invite-member": { window: 3600, max: 20 },
			},
		},

		advanced: {
			ipAddress: { ipAddressHeaders: [AUTH_CLIENT_IP_HEADER] },
			useSecureCookies:
				runtimeNodeEnv === "production" ||
				safeParseUrl(getConfiguredPublicOrigin())?.protocol === "https:",
			...(process.env.AUTH_COOKIE_DOMAIN
				? {
						crossSubDomainCookies: {
							enabled: true,
							domain: process.env.AUTH_COOKIE_DOMAIN,
						},
					}
				: {}),
		},

		trustedOrigins: Array.from(trustedOriginSet),

		// Better Auth answers an endpoint's unexpected error with a bare 500 and
		// only console-prints it; route it to the structured log with its request.
		onAPIError: { onError: logUnhandledAuthEndpointError },
	});
	auth.handler = withAuthRequestScope(
		withSignInScope(withTrustedAuthIP(withGenericOAuthRoutes(auth.handler))),
	);
	sessionApi = auth;
	// betterAuth's inferred return narrows generics per call site (socialProviders
	// shape, required-vs-optional database/secret); the cache stores the general
	// Auth<BetterAuthOptions> shape, so widen via unknown.
	if (options.cache !== false) {
		authCache.set(cacheKey, auth as unknown as ReturnType<typeof betterAuth>);
	}
	return auth as unknown as ReturnType<typeof betterAuth>;
}
