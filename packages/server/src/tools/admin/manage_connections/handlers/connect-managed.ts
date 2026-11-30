import { enforceInboundPreToolGuardrails } from '../../../inbound-guardrails';
import type { ToolContext } from '../../../registry';
import { withFailureCode } from '../../../../utils/errors';
import { getDb } from '../../../../db/client';
import { getWorkspaceRole } from '../../../../utils/organization-access';
import { getOrgBySlug } from '../../../../workspace/multi-tenant';
import { resolveManagedAuthConnectorOffer } from '../../../../workspace/managed-auth-discovery';
import type { ConnectionsArgs, ManageConnectionsResult } from '../schemas';
import { handleRequiredManagedConnect } from './connect';
import {
	DEVICE_AUTOWIRE_SUPPRESSION_ERROR,
	hasDeviceAutowireSuppressionMarker,
} from '../../../../utils/device-autowire-suppression';

/**
 * What the caller does with a managed grant. The lender is not a workspace the
 * grant owner belongs to, so the ordinary connect guidance (poll
 * connections.get, open the lender's connection page) cannot be followed.
 */
export function managedGrantGuidance(organizationSlug: string, connectionSlug: string): string {
	return (
		`This grant is held by '${organizationSlug}' for the signed-in user only; no provider data is synced there. ` +
		`Use it from a local Lobu runtime: declare the connection in lobu.config.ts with ` +
		`managedBy: { org: '${organizationSlug}', connectionSlug: '${connectionSlug}' }, then run lobu apply with the same cloud login. ` +
		`Do not select '${organizationSlug}' as a workspace and do not create feeds there. ` +
		`To disconnect later, the user revokes Lobu's access in their provider account settings; Lobu marks the grant revoked the next time it is refreshed.`
	);
}

/**
 * Start a managed OAuth grant from any workspace context.
 *
 * The lender + active app profile are validated from Postgres first. The
 * caller is NOT enrolled in the lender: the grant is a consent-only connection
 * they own (`created_by`), and owning it is the whole authorization. The connect
 * runs in the lender with the role the caller actually holds there, which is
 * none for everyone but the lender's own staff, and handleConnect refuses to
 * create an ordinary cloud-synced connection if the managed signal no longer
 * holds.
 */
export async function handleConnectManaged(
	args: Extract<ConnectionsArgs, { action: 'connect_managed' }>,
	ctx: ToolContext,
): Promise<ManageConnectionsResult> {
	if (hasDeviceAutowireSuppressionMarker(args.config)) {
		return withFailureCode({ error: DEVICE_AUTOWIRE_SUPPRESSION_ERROR }, 'VALIDATION');
	}
	if (!ctx.isAuthenticated || !ctx.userId) {
		return withFailureCode({ error: 'Lobu login is required before using managed auth.' }, 'PERMISSION');
	}
	const unavailable = () => withFailureCode({
		error: `No active managed OAuth offer for connector '${args.connector_key}' was found in '${args.managed_by_org}'. Discover organizations.list again before retrying.`,
	}, 'NOT_FOUND');
	const organizationSlug = await resolveManagedAuthConnectorOffer({
		organizationSlug: args.managed_by_org,
		connectorKey: args.connector_key,
	});
	if (!organizationSlug) return unavailable();
	const target = await getOrgBySlug(organizationSlug);
	if (!target) return unavailable();

	// The lender's inbound guardrails run before anything is written there.
	await enforceInboundPreToolGuardrails({ ...ctx, organizationId: target.id });

	const managedCtx: ToolContext = {
		...ctx,
		organizationId: target.id,
		memberRole: await getWorkspaceRole(getDb(), target.id, ctx.userId),
		scopedToOrg: true,
		allowCrossOrg: false,
		grantedOrganizationIds: [target.id],
		directSearchFederation: false,
	};
	const result = await handleRequiredManagedConnect(
		{
			action: 'connect',
			connector_key: args.connector_key,
			...(args.display_name ? { display_name: args.display_name } : {}),
			...(args.slug ? { slug: args.slug } : {}),
			...(args.config ? { config: args.config } : {}),
		},
		managedCtx,
	);
	if ('error' in result || !('slug' in result) || typeof result.slug !== 'string') return result;

	// Lender pages are for its staff; the grant owner gets the local next step.
	const { view_url: _viewUrl, message: _message, instructions: _instructions, ...grant } =
		result as typeof result & { view_url?: unknown; message?: unknown; instructions?: unknown };
	const guidance = managedGrantGuidance(organizationSlug, result.slug);
	return (
		'connect_url' in grant && grant.connect_url
			? {
					...grant,
					instructions:
						`Open the exact connect_url so the user can authorize their own account; explain the requested permissions first. ` +
						`To check progress, call connections.connectManaged again with the same arguments: status 'active' means the grant is ready. ${guidance}`,
				}
			: {
					...grant,
					message: `Managed grant ${'status' in grant ? String(grant.status) : 'recorded'}. ${guidance}`,
				}
	) as ManageConnectionsResult;
}
