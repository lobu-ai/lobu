import type { BedrockModelCatalog } from "../../services/bedrock-model-catalog.js";
import type {
  ModelListingCredential,
  ProviderModel,
} from "../../modules/module-system.js";
import { BaseProviderModule } from "../base-provider-module.js";
import type { AuthProfilesManager } from "../settings/auth-profiles-manager.js";

const BEDROCK_ROUTE_PREFIX = "/api/bedrock/openai";
const BEDROCK_BASE_URL_ENV = "AMAZON_BEDROCK_BASE_URL";
const BEDROCK_CREDENTIAL_ENV = "AMAZON_BEDROCK_API_KEY";

function hasAwsCredentialHint(): boolean {
  // Explicit opt-in always wins
  if (process.env.BEDROCK_ENABLED === "true") return true;

  // Only auto-enable when an actual credential source is present.
  // Region alone is not sufficient — it doesn't provide authentication.
  return Boolean(
    process.env.AWS_PROFILE ||
      process.env.AWS_ACCESS_KEY_ID ||
      process.env.AWS_WEB_IDENTITY_TOKEN_FILE ||
      process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
      process.env.AWS_BEARER_TOKEN_BEDROCK
  );
}

export class BedrockProviderModule extends BaseProviderModule {
  constructor(
    authProfilesManager: AuthProfilesManager,
    private readonly modelCatalog: BedrockModelCatalog
  ) {
    super(
      {
        providerId: "amazon-bedrock",
        providerDisplayName: "Amazon Bedrock",
        providerIconUrl:
          "https://www.google.com/s2/favicons?domain=aws.amazon.com&sz=128",
        credentialEnvVarName: BEDROCK_CREDENTIAL_ENV,
        secretEnvVarNames: [BEDROCK_CREDENTIAL_ENV],
        authType: "api-key",
        apiKeyInstructions:
          "No end-user API key is required. Run the gateway on AWS with IAM credentials available to the gateway process and set AWS_REGION (or AWS_DEFAULT_REGION).",
        apiKeyPlaceholder: "Not required",
        catalogDescription:
          "Use Amazon Bedrock models through gateway-owned AWS credentials",
        modelsDevId: "amazon-bedrock",
      },
      authProfilesManager
    );
    this.name = "amazon-bedrock-provider";
  }

  override hasSystemKey(): boolean {
    return hasAwsCredentialHint();
  }

  override injectSystemKeyFallback(
    envVars: Record<string, string>
  ): Record<string, string> {
    // Bedrock has no key to fall back to: the gateway signs with its own AWS
    // credentials, and a caller presents its worker token instead.
    return envVars;
  }

  override getProxyBaseUrlMappings(
    proxyUrl: string,
    agentId?: string,
    context?: import("../../embedded.js").ProviderCredentialContext
  ): Record<string, string> {
    const gatewayBase = proxyUrl.replace(/\/api\/proxy\/?$/, "");
    const base = `${gatewayBase}${BEDROCK_ROUTE_PREFIX}`;
    return {
      [BEDROCK_BASE_URL_ENV]: `${base}${this.buildAgentScopedSuffix(
        agentId,
        context
      )}`,
    };
  }

  buildCredentialPlaceholder(
    _agentId: string,
    context?: import("../../embedded.js").ProviderCredentialContext
  ): string {
    // The /api/bedrock/* route authenticates callers with a worker JWT, so the
    // "placeholder" a turn receives in its envelope is the turn's own token.
    return context?.workerToken ?? "";
  }

  /**
   * Bedrock lists with the gateway's own AWS credentials, not a stored key, so
   * the listing credential is ignored. AWS failures propagate to the caller.
   */
  async listModels(
    _credential: ModelListingCredential | null,
    _signal: AbortSignal
  ): Promise<ProviderModel[]> {
    return this.modelCatalog.listModelOptions();
  }
}
