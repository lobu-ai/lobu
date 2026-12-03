import type { ScopedConnectorDefinitionRow } from '../../../catalog/connector-definitions';
import type { AuthProfileRow } from '../../../utils/auth-profiles';
import type { ToolContext } from '../../registry';
import { selectedBrowserRequirement } from '../../../connectors/browser-resource';
import { resolveDeviceBinding } from '../manage_connections/handlers/device-binding';
import { buildConnectionSetupContinuation } from './connect-setup-continuation';
import { CHROME_INSTALL_INSTRUCTIONS, CHROME_WEB_STORE_URL } from '../../../connectors/chrome-extension';

/** Shared by create and connect; a saved row cannot bypass the dependency. */
export async function checkBrowserConnectionSetup(params: {
  action: 'create' | 'connect'; connector: ScopedConnectorDefinitionRow;
  profile?: AuthProfileRow | null; deviceWorkerId?: string | null; ctx: ToolContext; setupUrl?: string;
  pendingLiveBrowser?: boolean;
  config?: Record<string, unknown> | null;
}) {
  const browser = selectedBrowserRequirement(params.connector.browser, params.connector.auth_schema,
    params.pendingLiveBrowser ? 'browser_session' : params.profile?.profile_kind, false, params.config);
  if (!browser) return null;
  const deviceId = params.profile?.device_worker_id ?? params.deviceWorkerId;
  if (!deviceId) return buildConnectionSetupContinuation({ action: params.action,
    connectorKey: params.connector.key, setupFamily: 'browser', nextAction: 'pair_browser', setupUrl: params.setupUrl,
    installUrl: CHROME_WEB_STORE_URL,
    instructions: `Pair and choose a Chrome browser for this connection, then retry setup. ${CHROME_INSTALL_INSTRUCTIONS}` });
  const binding = await resolveDeviceBinding({ organizationId: params.ctx.organizationId,
    userId: params.ctx.userId, connector: params.connector, deviceWorkerId: deviceId, browser: true });
  if ('error' in binding) return binding;
  if (browser.accountProbe && params.profile && params.profile.auth_data?.mode !== 'live') {
    return { error: 'This connector requires a live browser account. Choose a Chrome browser instead of a captured-cookie profile.' };
  }
  return null;
}
