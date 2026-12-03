import { BROWSER_VERIFY_OPERATION } from '@lobu/connector-sdk';
import { toToolErrorCode, type ToolErrorCode } from '@lobu/core';
import type { Env } from '../../../index';
import type { ToolContext } from '../../registry';
import { handleExecute } from '../manage_operations/handlers/execute';
import { buildConnectionSetupContinuation } from './connect-setup-continuation';
import { DUPLICATE_SOURCE_TABS_REASON, duplicateSourceTabsMessage } from '../../../worker-api/browser-source-tab';

/** Setup and retry use the same policy-governed operation as an explicit account check. */
export async function verifyBrowserConnection(connectionId: number, ctx: ToolContext) {
  return handleExecute({ action: 'execute', connection_id: connectionId,
    operation_key: BROWSER_VERIFY_OPERATION, input: {} }, ctx, {} as Env);
}

type VerifyResult = Awaited<ReturnType<typeof verifyBrowserConnection>>;

/**
 * Why a verification did not leave the browser usable, or undefined when it
 * did. A completed run is not enough: its source tab must also be ready.
 */
export function browserVerificationFailure(result: VerifyResult, origins: string[]): { message: string; code?: ToolErrorCode } | undefined {
  if ('status' in result && result.status === 'completed') {
    const output = ('output' in result ? result.output : undefined) as { browser_ready?: unknown; source?: Record<string, unknown> } | undefined;
    if (output?.browser_ready !== false) return undefined;
    const source = output.source ?? {};
    const state = typeof source.state === 'string' ? source.state : 'not_ready';
    if (source.reason === DUPLICATE_SOURCE_TABS_REASON) {
      return { message: duplicateSourceTabsMessage({ state, matching_tabs: Number(source.matching_tabs) }, origins), code: 'PRECONDITION_FAILED' };
    }
    const reason = typeof source.reason === 'string' ? `: ${source.reason}` : '';
    return { message: `The source page in the selected browser is not ready yet (${state}${reason}). Let it finish loading, then verify again.`,
      code: 'UPSTREAM_UNAVAILABLE' };
  }
  const message = 'error' in result ? String(result.error) : 'error_message' in result && result.error_message
    ? String(result.error_message) : 'Complete the browser verification operation, then retry the account check.';
  // The verification run already classified its own failure; report that code.
  const code = toToolErrorCode((result as { error_code?: unknown }).error_code)
    ?? ('status' in result && result.status === 'timeout' ? 'UPSTREAM_TIMEOUT' : undefined);
  return { message, ...(code ? { code } : {}) };
}

export async function completeBrowserConnectionSetup(params: {
  action: 'create' | 'connect'; connectionId: number; connectorKey: string; slug: string;
  setupUrl?: string; origins: string[]; ctx: ToolContext;
}) {
  const failure = browserVerificationFailure(await verifyBrowserConnection(params.connectionId, params.ctx), params.origins);
  if (!failure) return null;
  return buildConnectionSetupContinuation({ action: params.action, connectorKey: params.connectorKey,
    connectionId: params.connectionId, slug: params.slug, setupFamily: 'browser', nextAction: 'open_setup',
    setupUrl: params.setupUrl, instructions: failure.message,
    resumeCall: { sdk_method: 'operations.execute', arguments: [{ connection_id: params.connectionId,
      operation_key: BROWSER_VERIFY_OPERATION, input: {} }] } });
}
