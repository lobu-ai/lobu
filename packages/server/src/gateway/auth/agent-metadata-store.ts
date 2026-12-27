import {
  type AgentConfigStore,
  type AgentMetadata,
  createLogger,
} from "@lobu/core";

const logger = createLogger("agent-metadata-store");

/**
 * User-facing metadata reader/writer. Thin overlay over the host's
 * `AgentConfigStore`.
 */
export class AgentMetadataStore {
  constructor(private readonly configStore: AgentConfigStore) {}

  async getMetadata(agentId: string): Promise<AgentMetadata | null> {
    return this.configStore.getMetadata(agentId);
  }

  /**
   * Update agent metadata (partial update). Only `name`, `description`, and
   * `lastUsedAt` are accepted.
   */
  async updateMetadata(
    agentId: string,
    updates: Partial<Pick<AgentMetadata, "name" | "description" | "lastUsedAt">>
  ): Promise<void> {
    await this.configStore.updateMetadata(agentId, updates);
    logger.info(`Updated metadata for agent ${agentId}`);
  }

  /**
   * Delete agent metadata. DB triggers on `agents` clean up dependent rows:
   * write-gate policy rows (20260710140000) and the agent's active Automations
   * (20260719121000, archived — chat routing must stop resolving the agent).
   */
  async deleteAgent(agentId: string): Promise<void> {
    await this.configStore.deleteMetadata(agentId);
    logger.info(`Deleted metadata for agent ${agentId}`);
  }

  async listAllAgents(): Promise<AgentMetadata[]> {
    return this.configStore.listAgents();
  }
}
