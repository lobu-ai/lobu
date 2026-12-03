/**
 * Which open tab serves a browser source.
 *
 * A site such as WhatsApp Web keeps one tab per browser profile live; every
 * other tab on its origin stays unready. A connector that declares a
 * `readinessProbe` therefore never picks its own tab: verify_browser and every
 * operation call `selectBrowserSourceTab`, and the choice is pinned on the
 * parent run (`run_metadata`, so every replica serving a later step of the same
 * run reads the same tab) for the rest of that operation.
 */

import type { BrowserSourceReadiness, ConnectorBrowserRequirement } from '@lobu/connector-sdk';
import { getDb } from '../db/client';
import type { ChromeActionDispatchResult } from './dispatch-chrome-action';

/** Parent-run metadata key holding the pinned source tab. */
export const BROWSER_SOURCE_TAB_KEY = 'browser_source_tab';
/** How long a choice waits for a tab to report ready. */
const SOURCE_READINESS_DEADLINE_MS = 30_000;
/** Leave room for discovery and another tab even on the ordinary read's shorter budget. */
const SOURCE_READINESS_CANDIDATE_MS = 5_000;
const SOURCE_READINESS_POLL_MS = 500;

interface BrowserSourceTab extends BrowserSourceReadiness {
  tab_id: number;
  /** Open tabs on the declared origins, including ones Lobu may not drive. */
  matching_tabs: number;
}

type BrowserStep = (
  actionKey: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<ChromeActionDispatchResult>;

type Probed = BrowserSourceReadiness | { refused: true };

function readiness(value: unknown): BrowserSourceReadiness {
  const report = value as { ready?: unknown; state?: unknown; reason?: unknown } | null;
  if (!report || typeof report !== 'object' || typeof report.ready !== 'boolean' || typeof report.state !== 'string') {
    return { ready: false, state: 'probe_invalid' };
  }
  return {
    ready: report.ready,
    state: report.state.slice(0, 100),
    ...(typeof report.reason === 'string' && report.reason ? { reason: report.reason.slice(0, 200) } : {}),
  };
}

export function parseBrowserSourceTab(value: unknown): BrowserSourceTab | undefined {
  const tab = value as Partial<BrowserSourceTab> | null | undefined;
  if (!tab || !Number.isSafeInteger(tab.tab_id) || !Number.isSafeInteger(tab.matching_tabs)) return undefined;
  return { ...readiness(tab), tab_id: tab.tab_id!, matching_tabs: tab.matching_tabs! };
}

/** The verify_browser `source` field. */
export function browserSourceOutput(tab: BrowserSourceTab) {
  return { ready: tab.ready, state: tab.state, ...(tab.reason ? { reason: tab.reason } : {}),
    tab_id: tab.tab_id, matching_tabs: tab.matching_tabs };
}

/** Several tabs are open on the source and none is ready: a person has to close one or grant tab access. */
export const DUPLICATE_SOURCE_TABS_REASON = 'browser_source_duplicate_tabs' as const;

export function duplicateSourceTabsMessage(tab: Pick<BrowserSourceTab, 'state' | 'matching_tabs'>, origins: string[]): string {
  const site = origins.map((origin) => new URL(origin).host).join(' / ');
  return `${site} is open in ${tab.matching_tabs} tabs in the paired Chrome and none of them is ready (Lobu's tab: ${tab.state}). `
    + `Close the extra ${site} tabs, or allow "Manage open tabs" in the Lobu extension's Permissions so Lobu can use the one that is ready, then retry.`;
}

/**
 * Choose the source tab: the extension's warm tab if it is ready, else the
 * most recently used ready tab it may drive. A user's own tab is a candidate
 * only while the extension allows driving it ("Manage open tabs"); a refusal
 * drops it, and no tab is reloaded or closed here. Where the connector
 * declares an account probe and a bound account exists, a tab signed into
 * another account is never chosen over the others.
 *
 * Readiness is polled to a deadline: verify_browser waits for its tab to be
 * ready, an operation waits only while there is a choice to make. With no
 * ready tab the warm tab is returned with its last state; the caller decides
 * what several unready tabs mean. `accountVerified` says the chosen tab's
 * account probe already matched the bound account during this choice.
 */
export async function selectBrowserSourceTab(params: {
  requirement: ConnectorBrowserRequirement;
  boundAccountId: string | null;
  waitForReady: boolean;
  step: BrowserStep;
  signal?: AbortSignal;
}): Promise<{ tab: BrowserSourceTab; accountVerified: boolean } | { failure: ChromeActionDispatchResult }> {
  const { requirement, step, signal } = params;
  const expression = requirement.readinessProbe!.expression;
  const deadline = Date.now() + SOURCE_READINESS_DEADLINE_MS;
  const nav = await step('navigate', {
    url: requirement.accountProbe?.url ?? `${requirement.origins[0]}/`, persistent: true, wait_for_load: true,
  });
  if (nav.status !== 'completed') return { failure: nav };
  const warm = nav.output?.tab_id;
  if (typeof warm !== 'number') return { failure: { status: 'failed', error_message: 'Chrome did not return the source tab.' } };

  // A candidate's readiness and identity share a slice of the choice's deadline.
  const bounded = (candidateDeadline: number) => AbortSignal.any([
    AbortSignal.timeout(Math.max(1, candidateDeadline - Date.now())), ...(signal ? [signal] : []),
  ]);
  const probe = async (tabId: number, candidateDeadline: number): Promise<Probed> => {
    const result = await step('evaluate', { tab_id: tabId, expression, await_promise: true }, bounded(candidateDeadline));
    if (result.status === 'completed') return readiness(result.output?.value);
    if (result.error_code === 'PRECONDITION_FAILED') return { refused: true };
    return { ready: false, state: 'unresponsive', ...(result.error_code ? { reason: result.error_code } : {}) };
  };
  const accountProbe = requirement.accountProbe;
  const accounts = new Map<number, boolean>();
  const signedIntoBoundAccount = async (tabId: number, candidateDeadline: number): Promise<boolean | undefined> => {
    if (!accountProbe || !params.boundAccountId) return true;
    if (!accounts.has(tabId)) {
      const result = await step('evaluate', { tab_id: tabId, expression: accountProbe.expression, await_promise: true }, bounded(candidateDeadline));
      // A failed probe did not observe a different account. Retry it within the remaining selection budget.
      if (result.status !== 'completed') return result.error_code === 'PRECONDITION_FAILED' ? false : undefined;
      const accountId = (result.output?.value as { accountId?: unknown } | null | undefined)?.accountId;
      accounts.set(tabId, accountId === params.boundAccountId);
    }
    return accounts.get(tabId)!;
  };

  let matching = 1;
  let listed = false;
  /** Other drivable-looking tabs on the declared origins, most recently used first. */
  const listOthers = async (): Promise<number[]> => {
    listed = true;
    // An extension that cannot list tabs leaves the warm tab as the only candidate.
    const listing = await step('list_tabs', {});
    const tabs = listing.status === 'completed' && Array.isArray(listing.output?.tabs)
      ? (listing.output.tabs as Array<Record<string, unknown>>).filter((tab) => {
        if (typeof tab.tab_id !== 'number' || typeof tab.url !== 'string') return false;
        try { return requirement.origins.includes(new URL(tab.url).origin); } catch { return false; }
      })
      : [];
    matching = new Set([warm, ...tabs.map((tab) => tab.tab_id as number)]).size;
    // A discarded tab has no live page, and reviving it would reload a tab the user parked.
    return tabs
      .filter((tab) => tab.tab_id !== warm && tab.discarded !== true)
      .sort((a, b) => Number(b.last_accessed ?? 0) - Number(a.last_accessed ?? 0))
      .map((tab) => tab.tab_id as number);
  };
  let candidates = [warm, ...(params.waitForReady ? await listOthers() : [])];
  let warmState: BrowserSourceReadiness = { ready: false, state: 'unresponsive' };
  /** Probe `tabs` in order; the first ready one signed into the bound account wins. */
  const firstReady = async (tabs: number[]): Promise<BrowserSourceTab | undefined> => {
    for (const [index, tabId] of tabs.entries()) {
      if (Date.now() >= deadline || signal?.aborted) break;
      // Before discovery, reserve a share for an alternative we do not know yet.
      const remainingCandidates = tabs.length - index + (listed ? 0 : 1);
      const candidateDeadline = Date.now() + Math.min(SOURCE_READINESS_CANDIDATE_MS,
        Math.floor((deadline - Date.now()) / remainingCandidates));
      const state = await probe(tabId, candidateDeadline);
      if ('refused' in state) {
        candidates = candidates.filter((candidate) => candidate !== tabId);
        continue;
      }
      if (tabId === warm) warmState = state;
      if (!state.ready) continue;
      const accountMatches = await signedIntoBoundAccount(tabId, candidateDeadline);
      if (accountMatches) return { ...state, tab_id: tabId, matching_tabs: matching };
      if (accountMatches === false) candidates = candidates.filter((candidate) => candidate !== tabId);
    }
    return undefined;
  };
  for (;;) {
    // Warm tab first, then most recently used.
    const chosen = await firstReady([...candidates]);
    if (chosen) return { tab: chosen, accountVerified: accounts.get(chosen.tab_id) === true };
    if (!listed) {
      // Listed only once the warm tab missed: the ordinary ready case costs no extra step.
      const others = await listOthers();
      candidates = [...candidates, ...others];
      const other = await firstReady(others);
      if (other) return { tab: other, accountVerified: accounts.get(other.tab_id) === true };
    }
    if (!(params.waitForReady || matching > 1) || Date.now() >= deadline || signal?.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(SOURCE_READINESS_POLL_MS, Math.max(0, deadline - Date.now()))));
  }
  return { tab: { ...warmState, ready: false, tab_id: warm, matching_tabs: matching }, accountVerified: false };
}

/**
 * Pin the choice on the parent run once. A concurrent step of the same run
 * that chose first wins; every step reads the stored tab back.
 */
export async function pinBrowserSourceTab(
  organizationId: string,
  parentRunId: number,
  tab: BrowserSourceTab,
): Promise<BrowserSourceTab | undefined> {
  const sql = getDb();
  await sql`UPDATE runs SET run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${sql.json({ [BROWSER_SOURCE_TAB_KEY]: tab })}
    WHERE id = ${parentRunId} AND organization_id = ${organizationId} AND status = 'running'
      AND NOT (COALESCE(run_metadata, '{}'::jsonb) ? ${BROWSER_SOURCE_TAB_KEY})`;
  const [row] = await sql`SELECT run_metadata->${BROWSER_SOURCE_TAB_KEY} AS tab FROM runs
    WHERE id = ${parentRunId} AND organization_id = ${organizationId} AND status = 'running'`;
  return parseBrowserSourceTab(row?.tab);
}
