import { getDb } from "../../db/client.js";
import { PostgresSecretStore } from "../../lobu/stores/postgres-secret-store.js";
import { type SecretStore, SecretStoreRegistry } from "../secrets/index.js";

/** Load a connection's bot-token `secret://` ref (top-level or chatMetadata). */
export async function loadBotTokenRef(
  connectionId: number,
  organizationId: string,
): Promise<string | null> {
  const [row] = await getDb()<{ bot_token_ref: string | null }>`
    SELECT COALESCE(config->>'botToken', config->'chatMetadata'->>'botToken') AS bot_token_ref
    FROM connections
    WHERE id = ${connectionId}
      AND organization_id = ${organizationId}
      AND connector_key = 'slack'
      AND deleted_at IS NULL
    LIMIT 1
  `;
  return row?.bot_token_ref ?? null;
}

/** Slack bot tokens are written under the default (Postgres) scheme, so this
 *  resolves them exactly as the gateway's store. */
export function slackSecretStore(): SecretStore {
  const pg = new PostgresSecretStore();
  return new SecretStoreRegistry(pg, { secret: pg });
}
