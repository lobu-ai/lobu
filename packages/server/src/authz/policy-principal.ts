import { type DbClient, pgBigintArray, pgTextArray } from "../db/client";
import type { ConnectorPolicyPrincipal } from "./connector-policy";
import { automationIdFromPrincipalId, type EntityPolicyPrincipalKind } from "./entity-policy";

const PRINCIPAL_KINDS: readonly EntityPolicyPrincipalKind[] = ["user", "agent", "automation", "app"];

const APP_KEY_PREFIXES = ["web:", "client:", "local:", "pat:"];

/** Why `key` can't name a connected app, or null when it is a well-formed app key. */
export function appKeyProblem(key: string, field: string): string | null {
	if (key.length > 255 || key.trim() !== key || !APP_KEY_PREFIXES.some((prefix) => key.startsWith(prefix) && key.length > prefix.length)) {
		return `${field} must be an app key: web:<domain>, client:<id>, local:<name> or pat:<id>.`;
	}
	// Derived web keys are lowercase; a mixed-case key would never match a caller.
	if (key.startsWith("web:") && key !== key.toLowerCase()) return "A web: app key must be lowercase.";
	return null;
}

type StoredPrincipal = { kind: string | null; id: string | null };

/** Resolve each stored identity in order. A collection read needs at most one lookup per name source. */
export async function resolvePolicyPrincipals(
	sql: DbClient, organizationId: string, stored: StoredPrincipal[], workspacePatsOnly = false,
): Promise<ConnectorPolicyPrincipal[]> {
	const agents = new Set<string>();
	const automations = new Set<number>();
	const clients = new Set<string>();
	const pats = new Set<number>();
	const principals = stored.map((item): ConnectorPolicyPrincipal => {
		const kind = PRINCIPAL_KINDS.find(candidate => candidate === item.kind) ?? "user";
		const { id } = item;
		const principal = { kind, id, label: null as string | null };
		if (id === null) return principal;
		if (kind === "agent") agents.add(id);
		if (kind === "automation") {
			const number = automationIdFromPrincipalId(id);
			if (number !== null) automations.add(number);
		}
		if (kind === "app") {
			const separator = id.indexOf(":");
			const value = id.slice(separator + 1);
			if (separator <= 0 || !value) return principal;
			switch (id.slice(0, separator)) {
				case "web":
				case "local": principal.label = value; break;
				case "client": clients.add(value); break;
				case "pat": {
					const number = Number(value);
					if (Number.isSafeInteger(number) && number > 0) pats.add(number);
					break;
				}
			}
		}
		return principal;
	});
	type NameRow = { id: string; label: string | null };
	const [agentNames, automationNames, clientNames, patNames] = await Promise.all([
		agents.size ? sql<NameRow>`SELECT id, name AS label FROM agents WHERE organization_id = ${organizationId} AND id = ANY(${pgTextArray([...agents])}::text[])` : [],
		automations.size ? sql<NameRow>`SELECT id::text, name AS label FROM automations WHERE organization_id = ${organizationId} AND id = ANY(${pgBigintArray([...automations])}::bigint[])` : [],
		clients.size ? sql<NameRow>`SELECT id, client_name AS label FROM oauth_clients WHERE id = ANY(${pgTextArray([...clients])}::text[])` : [],
		pats.size ? sql<NameRow>`SELECT id::text, name AS label FROM personal_access_tokens
			WHERE (organization_id = ${organizationId} OR (NOT ${workspacePatsOnly} AND organization_id IS NULL))
			AND id = ANY(${pgBigintArray([...pats])}::bigint[])` : [],
	]);
	const agentLabels = new Map(agentNames.map(row => [row.id, row.label]));
	const automationLabels = new Map(automationNames.map(row => [`automation:${row.id}`, row.label]));
	const clientLabels = new Map(clientNames.map(row => [`client:${row.id}`, row.label]));
	const patLabels = new Map(patNames.map(row => [Number(row.id), row.label]));
	for (const principal of principals) {
		const { kind, id } = principal;
		if (id === null) continue;
		if (kind === "agent") principal.label = agentLabels.get(id) ?? null;
		if (kind === "automation") principal.label = automationLabels.get(id) ?? null;
		if (kind === "app" && id.startsWith("client:")) principal.label = clientLabels.get(id) ?? null;
		if (kind === "app" && id.startsWith("pat:")) principal.label = patLabels.get(Number(id.slice(4))) ?? null;
	}
	return principals;
}

/** The stored caller, named at decision time. */
export async function resolvePolicyPrincipal(sql: DbClient, organizationId: string, stored: StoredPrincipal) {
	const [principal] = await resolvePolicyPrincipals(sql, organizationId, [stored]);
	return principal;
}
