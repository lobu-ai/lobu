import { type MessagePayload, normalizeDomainPattern } from "@lobu/core";
import type { GrantStore } from "../permissions/grant-store.js";

export {
  buildCanonicalConversationKey,
  generateDeploymentName,
  type DeploymentIdentity,
} from "./deployment-identity.js";

/**
 * Nix binary-cache hosts auto-allowed while an agent has a Nix environment
 * configured. Config-derived like `networkConfig` domains: granted by the
 * sync while `nixConfig` is present, reconciled away when it is removed.
 */
const NIX_CACHE_DOMAINS = [
  "cache.nixos.org",
  "channels.nixos.org",
  "releases.nixos.org",
];

/**
 * npm registry hosts an operator may have granted out of band. Not derivable
 * from the message payload, so the domain reconcile must never revoke them.
 */
const NPM_REGISTRY_DOMAINS = ["registry.npmjs.org", "registry.npmmirror.com"];

/**
 * Per-agent gateway state for dispatch: holds the provider catalog the model
 * gate reads, and syncs per-agent egress grants into the store the HTTP proxy
 * reads at request time.
 *
 * It runs no workers. A turn is claimed over HTTP by a worker the gateway
 * never spawns.
 */
export class DeploymentManager {
  protected providerCatalogService?: import("../auth/provider-catalog.js").ProviderCatalogService;
  protected grantStore?: GrantStore;

  setProviderCatalogService(
    service: import("../auth/provider-catalog.js").ProviderCatalogService
  ): void {
    this.providerCatalogService = service;
  }

  /**
   * The provider-catalog service, when wired. Exposed so the message consumer
   * can enforce the exact-model allow-list at ENQUEUE time (before the payload
   * is persisted to the queue).
   */
  getProviderCatalogService():
    | import("../auth/provider-catalog.js").ProviderCatalogService
    | undefined {
    return this.providerCatalogService;
  }

  /**
   * Inject the grant store the per-message domain sync writes.
   */
  setGrantStore(store: GrantStore): void {
    this.grantStore = store;
  }

  /**
   * Sync per-agent network and Nix cache domain grants to the grant store.
   * Called on every message so config changes pick up without redeploying.
   *
   * Domains reconcile against Postgres UNCONDITIONALLY — the pod-local
   * cache is never trusted for them. Non-expiring domain rows are written
   * only by this sync (allow, deny, nix), so the active rows ARE the
   * previous state: rows outside the current config are revoked, expected
   * domains whose row is missing or has a flipped allow/deny flag are
   * (re-)granted. A cache-based skip is multi-replica-unsafe here (an
   * X→Y→X config sequence across two replicas leaves Y's rows active on
   * the replica whose warm cache still says X).
   */
  async syncNetworkConfigGrants(messageData: MessagePayload): Promise<void> {
    const agentId = messageData.agentId;
    if (!agentId) return;

    if (!this.grantStore) return;

    const orgId = messageData.organizationId;

    // ── Domains: PG-reconciled ──────────────────────────────────────────
    // pattern → denied flag, keyed in NORMALIZED form so alias spellings
    // ("*.example.com" vs ".example.com") collapse to the single grant row
    // they share. Denies are added last so a domain listed on both sides
    // collapses to deny (matching the proxy's deny precedence).
    const expectedDomains = new Map<string, boolean>();
    for (const domain of messageData.networkConfig?.allowedDomains ?? []) {
      expectedDomains.set(normalizeDomainPattern(domain), false);
    }
    if (
      messageData.nixConfig?.packages?.length ||
      messageData.nixConfig?.flakeUrl
    ) {
      for (const domain of NIX_CACHE_DOMAINS) {
        expectedDomains.set(domain, false);
      }
    }
    for (const domain of messageData.networkConfig?.deniedDomains ?? []) {
      expectedDomains.set(normalizeDomainPattern(domain), true);
    }

    const activeDomains = new Map<string, boolean>();
    for (const row of await this.grantStore.listGrants(agentId, orgId)) {
      if (row.kind !== "domain" || row.expiresAt !== null) continue;
      activeDomains.set(row.pattern, row.denied === true);
    }

    for (const [pattern, denied] of activeDomains) {
      if (expectedDomains.has(pattern)) continue;
      // Deploy-time infra ALLOW grants (npm registries for CLI backends) are
      // not derivable from the payload — exempt them. A denied row is never
      // exempt: a config-removed deny must be reconciled away or it becomes
      // unremovable (the deploy-time grant skips denied domains).
      if (!denied && NPM_REGISTRY_DOMAINS.includes(pattern)) continue;
      await this.grantStore.revoke(agentId, pattern, orgId);
    }
    for (const [pattern, denied] of expectedDomains) {
      if (activeDomains.get(pattern) !== denied) {
        await this.grantStore.grant(agentId, pattern, null, denied, orgId);
      }
    }
  }
}
