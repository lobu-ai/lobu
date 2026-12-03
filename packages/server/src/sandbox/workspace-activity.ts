import { resolveActingAutomationScope } from "../automations/automation-source";
import type { AccountToolContext } from "../tools/registry";
import { runWithActingAutomation } from "../utils/acting-automation-context";

/** Host-only: the context each built SDK client acts in. Never reaches the guest. */
const clientContexts = new WeakMap<object, AccountToolContext>();

export function bindClientContext(client: object, ctx: AccountToolContext): void {
	clientContexts.set(client, ctx);
}

/** Host-only: how an unselected account client picks the client a root call runs through. */
const rootCallClients = new WeakMap<object, (path: string) => Promise<object | null>>();

export function bindRootCallClient(client: object, select: (path: string) => Promise<object | null>): void {
	rootCallClients.set(client, select);
}

/**
 * The client a call to `path` on `client` itself (no `client.org(...)` in the
 * script) dispatches through: the selection its builder registered, else
 * `client`. An unselected account client with one live grant selects that
 * workspace for workspace methods; everything else keeps `client`.
 */
export async function clientForRootCall<T extends object>(client: T, path: string): Promise<T> {
	const select = rootCallClients.get(client);
	return ((select && (await select(path))) as T | null) ?? client;
}

/**
 * Run one SDK method call on `client` attributed to the Automation its context
 * acts as, the same scope `executeTool` gives a direct tool call.
 *
 * A script's SDK calls re-enter the host through an isolated-vm callback, which
 * does not carry Node's async context, so a scope set around the script is gone
 * by the time the handler writes its audit rows. Re-deriving it here from the
 * client's own context is what keeps a reaction's `client.entities.update`
 * from recording a change nobody made. `input` is the call's first argument,
 * where a declared `automation_source` lives; it is verified before use.
 */
export async function runAsClientActor<T>(
	client: object,
	input: unknown,
	call: () => Promise<T>,
): Promise<T> {
	const ctx = clientContexts.get(client);
	if (!ctx) return call();
	const acting = await resolveActingAutomationScope(ctx, input);
	return runWithActingAutomation(acting, call);
}

/**
 * Record a completed SDK call against the workspace `client` targets. Calls on
 * an account client (no workspace selected) record nothing.
 */
export function recordWorkspaceSdkCall(client: object, path: string): void {
	const ctx = clientContexts.get(client);
	if (ctx?.organizationId) recordWorkspaceActivity(ctx, ctx.organizationId, path);
}

/** Record that `method` did work in `organizationId` for this tool invocation. */
export function recordWorkspaceActivity(
	ctx: Pick<AccountToolContext, "workspaceActivity">,
	organizationId: string,
	method: string,
): void {
	if (!ctx.workspaceActivity) return;
	const methods = ctx.workspaceActivity.get(organizationId) ?? new Set<string>();
	methods.add(method);
	ctx.workspaceActivity.set(organizationId, methods);
}

/**
 * Every workspace a tool invocation acted in, with the agent it acted as there:
 * the context it resolved to (the connection's workspace, or the target a
 * `workspaceTarget` argument selected) plus each workspace its SDK calls
 * reached. Only an unbound session can reach another workspace
 * (`resolveCrossOrgToolContext` denies agent- and Automation-bound ones), so
 * every workspace but the resolved one is reached with no agent.
 */
export function workspacesActedIn(
	ctx: Pick<AccountToolContext, "workspaceActivity" | "organizationId" | "agentId">,
): Map<string, string | null> {
	const workspaces = new Map<string, string | null>();
	for (const organizationId of ctx.workspaceActivity?.keys() ?? []) {
		workspaces.set(organizationId, null);
	}
	if (ctx.organizationId) workspaces.set(ctx.organizationId, ctx.agentId ?? null);
	return workspaces;
}
