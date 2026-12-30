/**
 * Connector-contributed agent tooling.
 *
 * A connection whose connector declares `agentTooling` contributes three things
 * to the agent's sandbox: nix packages (so the CLI is on PATH), env vars (so it
 * is authenticated), and egress domains (so it can reach the provider). This
 * module turns the org's connection rows into that contribution: packages and
 * domains when a message is enqueued, env vars per sandbox command.
 *
 * The declaration is read from `connector_definitions.agent_tooling` — the
 * database, never connector code. Nothing here loads or executes a connector.
 */

import {
  createLogger,
  isValidDomainPattern,
  normalizeDomainPattern,
  parseJsonObject,
} from "@lobu/core";
import type {
  ConnectorAgentTooling,
  ConnectorAgentToolingEnv,
} from "@lobu/connector-sdk";
import { nixPackageAttrRef } from "@lobu/connector-sdk/nix-package";
import { resolveBundledAgentToolingMetadata } from "../../utils/connector-catalog";
import { trustedAppInstallationMethod } from "../installation/app-install-credentials.js";
import { isCloudMode } from "../../utils/cloud-mode";
import { getDb } from "../../db/client.js";
import {
  getAppInstallationAuthMethods,
  normalizeConnectorAuthSchema,
} from "../../utils/connector-auth.js";
import type {
  CredentialLeaseRegistry,
  LeaseScopeHints,
  LeaseSubject,
} from "./credential-lease.js";

const logger = createLogger("agent-tooling-resolver");

/**
 * A lease minted with less life than this is reported, because a provider
 * handing out a nearly-dead credential is a fault worth a log line even when
 * the command it is attached to will finish long before it lapses.
 */
const SHORT_LEASE_WARN_MS = 5 * 60_000;

function isShortLivedLease(expiresAt: Date): boolean {
  return expiresAt.getTime() - Date.now() <= SHORT_LEASE_WARN_MS;
}

/**
 * Env var names a connector may never contribute. A consumer that builds a base
 * environment and merges a contribution over it would let an unguarded name
 * REPLACE gateway-owned runtime state:
 * `WORKER_TOKEN` is the signed gateway credential (a contributed one would also
 * inherit the lease exemption from placeholder injection, so the worker would
 * authenticate with an attacker-chosen token), `HTTP_PROXY`/`HTTPS_PROXY`/
 * `NO_PROXY` route egress through the filtering proxy, and `PATH`/`HOME`/
 * `WORKSPACE_DIR`/`DISPATCHER_URL`/`NODE_OPTIONS`/`BUN_OPTIONS`/`NIX_*` decide
 * what code the sandbox executes and where.
 *
 * Enforced here rather than only at the merge site so a hostile declaration
 * never reaches an env map at all.
 */
const RESERVED_ENV_NAMES = new Set([
  "WORKER_TOKEN",
  "DISPATCHER_URL",
  "WORKSPACE_DIR",
  "PATH",
  "HOME",
  "NODE_ENV",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
]);

/**
 * True when a connector must not be allowed to set `name`. Compared
 * case-insensitively: `http_proxy` is honored by curl/git exactly like
 * `HTTP_PROXY`, so reserving only one spelling would reserve nothing.
 */
export function isReservedAgentToolingEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  // The whole NIX_ family steers package resolution for the sandbox.
  return RESERVED_ENV_NAMES.has(upper) || upper.startsWith("NIX_");
}

/** A connection row joined to its connector's declaration. */
interface ToolingConnectionRow {
  connection_id: string | number;
  connector_key: string;
  config: Record<string, unknown> | null;
  agent_tooling: unknown;
  auth_schema: unknown;
  definition_version: string;
}

/**
 * Validate a persisted `agent_tooling` value. The column is jsonb written by the
 * connector install path, so it is structurally untrusted at read time — a
 * malformed declaration must contribute nothing rather than inject a
 * non-string into the worker environment or the nix command line.
 *
 * Returns null when the value carries no usable contribution.
 */
export function parseAgentTooling(value: unknown): ConnectorAgentTooling | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;

  const packages = Array.isArray((raw.nix as Record<string, unknown>)?.packages)
    ? ((raw.nix as Record<string, unknown>).packages as unknown[]).filter(
        (pkg): pkg is string => {
          if (typeof pkg !== "string") return false;
          try {
            nixPackageAttrRef(pkg);
            return true;
          } catch {
            return false;
          }
        }
      )
    : [];

  const env: ConnectorAgentToolingEnv[] = Array.isArray(raw.env)
    ? (raw.env as unknown[]).flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const { name, credential } = entry as Record<string, unknown>;
        if (
          typeof name !== "string" ||
          name === "__proto__" ||
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
          isReservedAgentToolingEnvName(name)
        ) {
          return [];
        }
        // 'lease' is the only tier. Anything else is dropped, not defaulted:
        // the worker egress proxy raw-tunnels HTTPS CONNECT traffic, so an
        // opaque placeholder in a CLI env var would be sent to the provider
        // verbatim — there is no relay that could swap it inside TLS. A static
        // credential tier can only exist once a credential-aware relay does.
        if (credential !== "lease") return [];
        return [{ name, credential }];
      })
    : [];

  // A domain lands straight on the worker's deny-by-default egress allowlist,
  // so it gets the same shape check the operator-facing settings API applies —
  // `"*"`, `"*.com"`, `"https://evil.com/x"` and `"a.com, b.com"` must widen
  // egress by nothing rather than by everything.
  //
  // Accepted entries are normalized to the form grants are stored and matched
  // in, so a declaration spelling it `GitHub.COM` or `*.GitHub.COM` joins the
  // existing `github.com`/`.github.com` grant instead of adding a second row
  // for the same host.
  const domains = Array.isArray(raw.domains)
    ? (raw.domains as unknown[])
        .filter(isValidDomainPattern)
        .map(normalizeDomainPattern)
    : [];

  if (packages.length === 0 && env.length === 0 && domains.length === 0) {
    return null;
  }
  return {
    ...(packages.length > 0 ? { nix: { packages } } : {}),
    ...(env.length > 0 ? { env } : {}),
    ...(domains.length > 0 ? { domains } : {}),
  };
}

async function loadToolingConnections(
  organizationId: string
): Promise<ToolingConnectionRow[]> {
  const sql = getDb();
  return (await sql`
    SELECT c.id AS connection_id,
           c.connector_key,
           c.config,
           cd.agent_tooling,
           cd.auth_schema,
           cd.version AS definition_version
    FROM connections c
    JOIN connector_definitions cd
      ON cd.key = c.connector_key
     AND cd.organization_id = c.organization_id
     AND cd.status = 'active'
    WHERE c.organization_id = ${organizationId}
      AND c.deleted_at IS NULL
      AND c.status = 'active'
      AND cd.agent_tooling IS NOT NULL
    ORDER BY c.id
  `) as unknown as ToolingConnectionRow[];
}

type TrustedToolingMetadata = {
  tooling: ConnectorAgentTooling | null;
  authSchema: unknown;
};

async function resolveToolingMetadata(
  row: ToolingConnectionRow,
): Promise<TrustedToolingMetadata | null> {
  if (!isCloudMode()) {
    // The app-installation method names the env vars a lease is minted with,
    // so a stored definition counts only with the catalog's credential route.
    const trustedAuthSchema = (await trustedAppInstallationMethod(
      row.connector_key,
      row.auth_schema,
    ))
      ? row.auth_schema
      : null;
    return { tooling: parseAgentTooling(row.agent_tooling), authSchema: trustedAuthSchema };
  }

  // Cloud never trusts connector_definitions JSON: the packages, domains and
  // auth method an agent runs under come from the image file itself, resolved
  // below. The stored declaration is never a fallback.
  //
  // Resolution is pinned to an exact key@version: a near-miss here would widen
  // a worker's egress allowlist to another version's domains. Contributing
  // nothing until the definition re-syncs is the safe direction; a wrong
  // declaration is not.
  try {
    const metadata = await resolveBundledAgentToolingMetadata(
      row.connector_key,
      row.definition_version,
    );
    if (!metadata) return null;
    return { tooling: metadata.agentTooling, authSchema: metadata.authSchema };
  } catch (error) {
    logger.warn(
      { connector_key: row.connector_key, version: row.definition_version, error },
      "Ignoring Cloud agent tooling after bundled metadata resolution failed",
    );
    return null;
  }
}

/** The declaration-only half of the contribution: no credential is minted. */
export interface ResolvedAgentToolingDeclaration {
  packages: string[];
  domains: string[];
}

/**
 * Resolve the declaration-only contribution when a message is enqueued.
 * Credentials never enter the queue payload.
 *
 * Packages are returned alongside domains because every dispatch reconciles
 * egress grants against this payload: `syncNetworkConfigGrants` derives the nix
 * binary-cache hosts from `nixConfig.packages`, so a caller that folded domains
 * but not packages would revoke the substituter hosts that the contributed
 * packages need.
 */
export async function resolveAgentToolingDeclaration(params: {
  organizationId: string;
}): Promise<ResolvedAgentToolingDeclaration> {
  const packages = new Set<string>();
  const domains = new Set<string>();
  for (const row of await loadToolingConnections(params.organizationId)) {
    const trusted = await resolveToolingMetadata(row);
    if (!trusted) continue;
    const { tooling } = trusted;
    for (const pkg of tooling?.nix?.packages ?? []) packages.add(pkg);
    for (const domain of tooling?.domains ?? []) domains.add(domain);
  }
  // NOTE: packages and domains only — deliberately NO env, and no lease is
  // minted here. This path runs at DISPATCH, to decide what the sandbox needs
  // on PATH and which hosts it may reach; a credential minted at dispatch
  // would start ageing before the agent ran its first command.
  //
  // Leases are minted per command instead, by `resolveLeasedExecEnv` on the
  // exec route, which calls `resolveAgentTooling` below. Keeping the two apart
  // is what lets the declaration be cached per turn while the credential stays
  // as young as the command that uses it.
  return {
    packages: [...packages],
    domains: [...domains],
  };
}

/**
 * Mint the short-lived provider leases every eligible connection declares, as
 * the env vars for one sandbox command.
 *
 * Called per sandbox command by `resolveLeasedExecEnv` (the exec route), which
 * is the delivery boundary: the env it returns is attached to that one command
 * gateway-side and never round-trips through the worker.
 *
 * Eligibility (v1): every ACTIVE, non-deleted connection in the agent's org
 * whose connector declares `agent_tooling`. `connections.agent_id` is not an
 * attachment boundary for data connectors; it is the fallback agent for chat
 * connections, so it must not scope this resolver.
 *
 * Failure is always "contribute nothing": a connection whose lease cannot be
 * minted drops its env var and the command proceeds. A sandbox with no
 * GH_TOKEN reports itself unauthenticated; a command that failed on the lookup
 * tells the user nothing.
 */
export async function resolveAgentTooling(params: {
  agentId: string;
  organizationId: string;
  deploymentName: string;
  leaseRegistry: CredentialLeaseRegistry;
  runId?: number;
}): Promise<Record<string, string>> {
  const { agentId, organizationId } = params;
  const env: Record<string, string> = {};
  /** env name → the connection whose lease is in `env`, for collision logging. */
  const envSource = new Map<string, number>();

  for (const row of await loadToolingConnections(organizationId)) {
    const trusted = await resolveToolingMetadata(row);
    if (!trusted) continue;
    const { tooling, authSchema } = trusted;
    if (!tooling) {
      // Covers both a structurally malformed value and one whose every entry
      // was filtered out (an unknown credential tier, an invalid package name,
      // a domain that would have widened egress). Either way it contributes
      // nothing, and the connector key is what identifies which to go look at.
      logger.warn(
        { connector_key: row.connector_key },
        "Ignoring agent_tooling declaration with no usable contribution"
      );
      continue;
    }

    if (!tooling.env?.length) continue;

    const connectionId = Number(row.connection_id);
    const scope: LeaseScopeHints = {
      agentId,
      deploymentName: params.deploymentName,
      runId: params.runId,
    };

    for (const entry of tooling.env) {
      // One env var, one credential: a sandbox has a single $GH_TOKEN, so when
      // two connections of the same connector (two GitHub installations, say)
      // both claim it, someone loses. Lowest connection id wins — arbitrary,
      // but STABLE, so the agent does not silently swap identity between turns
      // as rows are added.
      //
      // This is a real limitation, not a resolved case: the agent can only see
      // what the winning installation can see, so a repo that lives only under
      // the other one is invisible to it. Logged at WARN with both connection
      // ids because the symptom an operator hits ("gh says 404 on a repo I can
      // see in the browser") is otherwise undiagnosable from the sandbox.
      // Fixing it properly means per-connection env naming or repo-aware
      // selection, which is a contract change, not a patch.
      // Own properties only: `env` is a plain object literal, so `in` would
      // report `toString`/`constructor`/`valueOf` as already claimed before
      // anything is minted — all of them pass the identifier check and none is
      // reserved, so such an entry would be dropped with a bogus collision WARN
      // naming an undefined `using_connection_id`.
      if (Object.hasOwn(env, entry.name)) {
        logger.warn(
          {
            env_name: entry.name,
            connector_key: row.connector_key,
            connection_id: connectionId,
            using_connection_id: envSource.get(entry.name),
            organization_id: organizationId,
            agent_id: agentId,
          },
          "Two connections claim the same agent-tooling env var; keeping the lower connection id. Repositories reachable only by the skipped connection will not be visible to the agent."
        );
        continue;
      }

      const subject = buildLeaseSubject(
        row,
        connectionId,
        organizationId,
        authSchema,
      );
      const lease = await params.leaseRegistry.mintFor(subject, scope);
      if (!lease) continue;
      env[entry.name] = lease.token;
      envSource.set(entry.name, connectionId);
      // A freshly minted token that is already near expiry means the provider
      // is issuing short-lived credentials (clock skew, or a fault). It is
      // still delivered — a short life beats none, and the command it is
      // attached to runs now.
      if (lease.expiresAt && isShortLivedLease(lease.expiresAt)) {
        logger.warn(
          {
            env_name: entry.name,
            connector_key: row.connector_key,
            connection_id: connectionId,
            expires_at: lease.expiresAt.toISOString(),
          },
          "Provider issued a lease that is already near expiry; the sandbox may lose this credential mid-conversation"
        );
      }
    }
  }

  return env;
}

/**
 * Build the lease subject from a connection row: its App-installation binding
 * (`config.installation_ref`) plus the connector method's declared provider and
 * gateway env-var NAMES. Never reads a credential.
 */
function buildLeaseSubject(
  row: ToolingConnectionRow,
  connectionId: number,
  organizationId: string,
  trustedAuthSchema: unknown,
): LeaseSubject {
  const config = parseJsonObject(row.config);
  const rawRef = config.installation_ref;
  const parsedRef =
    typeof rawRef === "number"
      ? rawRef
      : typeof rawRef === "string" && /^[0-9]+$/.test(rawRef)
        ? Number(rawRef)
        : null;
  const installationRef =
    parsedRef != null && Number.isSafeInteger(parsedRef) && parsedRef > 0
      ? parsedRef
      : null;

  const method = getAppInstallationAuthMethods(
    normalizeConnectorAuthSchema(trustedAuthSchema)
  )[0];

  return {
    connectionId,
    organizationId,
    connectorKey: row.connector_key,
    installationRef,
    provider: method?.provider ?? null,
    providerInstance: method?.providerInstance ?? null,
    appIdKey: method?.appIdKey ?? null,
    privateKeyKey: method?.privateKeyKey ?? null,
  };
}
