import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "@lobu/core";
import { LOBU_CONFIG_DIR } from "./context.js";
import type { RegisteredClient } from "./oauth.js";

/**
 * OAuth client registrations (RFC 7591) `lobu login` has made on this machine.
 *
 * They live apart from credentials.json because `lobu logout` deletes the
 * login, and a login that registered a new client every time left each old
 * registration on the workspace's Agents page as a disconnected app. Keyed by
 * registration endpoint, then client name: a registration belongs to the issuer
 * that minted it, and `--client-name` asks for a registration of its own.
 * Written with the same 0600 permissions as credentials.json because a
 * registration can carry a client secret.
 */
const OAUTH_CLIENTS_FILE = join(LOBU_CONFIG_DIR, "oauth-clients.json");

interface OAuthClientStore {
  version: 1;
  /** Registration endpoint → client name → saved client, validated on read. */
  registrations: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Missing or corrupt files read as empty: the cost is one new registration. */
async function readStore(): Promise<OAuthClientStore> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(OAUTH_CLIENTS_FILE, "utf-8")
    );
    if (isRecord(parsed) && isRecord(parsed.registrations)) {
      return { version: 1, registrations: parsed.registrations };
    }
  } catch {
    // Fall through to an empty store.
  }
  return { version: 1, registrations: {} };
}

export async function loadOAuthClient(
  registrationEndpoint: string,
  clientName: string
): Promise<RegisteredClient | null> {
  const { registrations } = await readStore();
  const issuer = registrations[registrationEndpoint];
  const saved: unknown = isRecord(issuer) ? issuer[clientName] : undefined;
  if (!isRecord(saved)) return null;
  const { clientId, clientSecret } = saved;
  if (typeof clientId !== "string" || clientId === "") return null;
  return typeof clientSecret === "string" && clientSecret !== ""
    ? { clientId, clientSecret }
    : { clientId };
}

/** Save a registration for later logins, or forget it when `client` is null. */
export async function saveOAuthClient(
  registrationEndpoint: string,
  clientName: string,
  client: RegisteredClient | null
): Promise<void> {
  const store = await readStore();
  const current = store.registrations[registrationEndpoint];
  const issuer: Record<string, unknown> = isRecord(current)
    ? { ...current }
    : {};
  if (client) {
    issuer[clientName] = client.clientSecret
      ? { clientId: client.clientId, clientSecret: client.clientSecret }
      : { clientId: client.clientId };
  } else {
    delete issuer[clientName];
  }
  if (Object.keys(issuer).length > 0) {
    store.registrations[registrationEndpoint] = issuer;
  } else {
    delete store.registrations[registrationEndpoint];
  }
  await atomicWriteFile(OAUTH_CLIENTS_FILE, JSON.stringify(store, null, 2));
}
