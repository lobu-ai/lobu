/**
 * Agent Management Routes - List and update user agents
 *
 * Routes:
 * - GET /api/v1/agents - List user's agents (requires token)
 * - PATCH /api/v1/agents/{agentId} - Update agent name/description
 */

import { createLogger } from "@lobu/core";
import { Hono } from "hono";
import type { AgentMetadataStore } from "../../auth/agent-metadata-store.js";
import type { SettingsTokenPayload } from "../../auth/settings/token-service.js";
import type { UserAgentsStore } from "../../auth/user-agents-store.js";
import { orgContext } from "../../../lobu/stores/org-context.js";
import { resolveSettingsLookupUserId } from "../shared/agent-ownership.js";
import {
  errorResponse,
  requireSession,
  withOwnedAgent,
} from "../shared/helpers.js";
import { routeFailure } from "../../../diagnostics.js";

const logger = createLogger("agent-routes");

interface AgentRoutesConfig {
  userAgentsStore: UserAgentsStore;
  agentMetadataStore: AgentMetadataStore;
}

/**
 * The `(agentId, organizationId)` pairs the caller owns, each org resolved from
 * an authoritative per-caller source — NEVER the unscoped `getMetadata` (a
 * global `WHERE id = $agentId` that returns an arbitrary tenant's row). The org
 * is the fence key for the listing, so it must be tenant-safe:
 *  - `agent_users` mappings → `findAgentOrganizations` (per-caller, may yield
 *    multiple orgs for the same agent id; each is a distinct owned instance).
 *  - external browser sessions also own via the legacy `agents.owner_user_id`
 *    column; `listAllAgents` is ambient-org-scoped (`listAgents` filters on the
 *    ALS org) and carries each row's `organizationId`, so it's safe to trust.
 * De-duped on `(agentId, organizationId)`.
 */
async function listOwnedAgentInstances(
  payload: SettingsTokenPayload,
  config: AgentRoutesConfig
): Promise<Array<{ agentId: string; organizationId: string }>> {
  const lookupUserId = resolveSettingsLookupUserId(payload);
  const byKey = new Map<string, { agentId: string; organizationId: string }>();
  const add = (agentId: string, organizationId: string) => {
    byKey.set(`${organizationId} ${agentId}`, { agentId, organizationId });
  };

  const mappedAgentIds = await config.userAgentsStore.listAgents(
    payload.platform,
    lookupUserId
  );
  for (const agentId of mappedAgentIds) {
    const orgs = await config.userAgentsStore.findAgentOrganizations(
      payload.platform,
      lookupUserId,
      agentId
    );
    for (const organizationId of orgs) add(agentId, organizationId);
  }

  if (payload.platform === "external") {
    const allAgents = await config.agentMetadataStore.listAllAgents();
    for (const agent of allAgents) {
      if (agent.owner.userId === lookupUserId && agent.organizationId) {
        add(agent.agentId, agent.organizationId);
      }
    }
  }

  return [...byKey.values()];
}

export function createAgentRoutes(config: AgentRoutesConfig): Hono {
  const router = new Hono();

  // GET /api/v1/agents - List user's agents
  router.get("/", async (c) => {
    const payload = await requireSession(c);
    if (payload instanceof Response) return payload;

    try {
      // Each owned instance carries its authoritative org (the fence key).
      const instances = await listOwnedAgentInstances(payload, config);

      const agents = [];
      for (const { agentId, organizationId } of instances) {
        // Read metadata scoped to the resolved org. getMetadata reads
        // the ambient ALS org, so pin it to THIS org so it selects the right
        // row instead of an arbitrary tenant's via the global lookup.
        const metadata = await orgContext.run({ organizationId }, () =>
          config.agentMetadataStore.getMetadata(agentId)
        );
        if (!metadata) continue;
        agents.push({
          agentId,
          name: metadata.name,
          description: metadata.description,
          createdAt: metadata.createdAt,
          lastUsedAt: metadata.lastUsedAt,
        });
      }

      return c.json({ agents });
    } catch (error) {
      throw routeFailure(c, errorResponse(c, "Failed to list agents", 500), error, "Failed to list agents");
    }
  });

  // PATCH /api/v1/agents/{agentId} - Update agent name/description
  router.patch("/:agentId", async (c) =>
    withOwnedAgent(
      c,
      {
        access: config,
        errorLabel: "Failed to update agent",
      },
      async ({ agentId }) => {
        const body = await c.req.json<{
          name?: string;
          description?: string;
        }>();
        const updates: { name?: string; description?: string } = {};

        if (body.name !== undefined) {
          const name = body.name.trim();
          if (!name || name.length > 100) {
            return errorResponse(c, "Name must be 1-100 characters", 400);
          }
          updates.name = name;
        }

        if (body.description !== undefined) {
          const desc = body.description.trim();
          if (desc.length > 200) {
            return errorResponse(
              c,
              "Description must be at most 200 characters",
              400
            );
          }
          updates.description = desc;
        }

        if (Object.keys(updates).length === 0) {
          return errorResponse(c, "No fields to update", 400);
        }

        await config.agentMetadataStore.updateMetadata(agentId, updates);
        logger.info(`Updated agent identity for ${agentId}`);
        return c.json({ success: true });
      }
    )
  );

  // NOTE: POST /api/v1/agents and DELETE /api/v1/agents/:agentId are served by
  // `agent.ts` (mounted first; Hono is first-match). A second handler here
  // would be dead code, so both are intentionally absent.

  logger.debug("Agent management routes registered");
  return router;
}
