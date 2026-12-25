export * from "./deployment-manager.js";

import { createLogger, moduleRegistry } from "@lobu/core";
import type { AgentSettingsStore } from "../auth/settings/agent-settings-store.js";
import type { ProviderCatalogService } from "../auth/provider-catalog.js";
import type { GrantStore } from "../permissions/grant-store.js";
import { DeploymentManager } from "./deployment-manager.js";
import type { AgentTurnDeps } from "./agent-turn-producer.js";
import { MessageConsumer } from "./message-consumer.js";

const logger = createLogger("orchestrator");

export class Orchestrator {
  private deploymentManager: DeploymentManager;
  private queueConsumer: MessageConsumer;
  private isRunning = false;

  constructor() {
    this.deploymentManager = new DeploymentManager();
    this.queueConsumer = new MessageConsumer(this.deploymentManager);
  }

  /**
   * Inject core services into the orchestrator after gateway initialization.
   */
  async injectCoreServices(
    providerCatalogService?: ProviderCatalogService,
    grantStore?: GrantStore,
    agentSettingsStore?: AgentSettingsStore,
    agentTurnMcp?: AgentTurnDeps["mcp"],
    agentTurnArtifacts?: AgentTurnDeps["artifacts"],
    agentTurnInstructions?: AgentTurnDeps["instructions"]
  ): Promise<void> {
    if (grantStore) {
      this.deploymentManager.setGrantStore(grantStore);
    }

    if (providerCatalogService) {
      this.deploymentManager.setProviderCatalogService(providerCatalogService);
    }

    this.queueConsumer.setAgentSettingsStore(agentSettingsStore);

    // Native turns read the agent's MCP servers and tools through the gateway's
    // existing MCP services.
    this.queueConsumer.setAgentTurnMcp(agentTurnMcp);
    // And a turn's attachments out of the same artifact store the gateway
    // published them into on the way in.
    this.queueConsumer.setAgentTurnArtifacts(agentTurnArtifacts);
    // And the platform identity block out of the providers the platform
    // adapters register on the instruction service.
    this.queueConsumer.setAgentTurnInstructions(agentTurnInstructions);
  }

  async start(): Promise<void> {
    try {
      await moduleRegistry.initAll();

      await this.queueConsumer.start();

      this.isRunning = true;
      logger.debug("Orchestrator started");
    } catch (error) {
      logger.error("❌ Failed to start orchestrator:", error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;

    this.isRunning = false;

    try {
      await this.queueConsumer.stop();

      logger.info("✅ Orchestrator stopped");
    } catch (error) {
      logger.error("❌ Error stopping orchestrator:", error);
    }
  }

  async getQueueStats() {
    return this.queueConsumer.getQueueStats();
  }
}
