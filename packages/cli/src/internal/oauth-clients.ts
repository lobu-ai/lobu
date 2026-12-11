import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "@lobu/core";
import { LOBU_CONFIG_DIR } from "./context.js";
import type { RegisteredClient } from "./oauth.js";

/**
 * OAuth client registrations (RFC 7591) `lobu login` has made on this machine.
 *
 * They live apart from credentials.json because `lobu logout` deletes the
 * login, and a login that registered a new client every time left each old
 * registration on the workspace's Agents page as a disconnected app. A
 * registration belongs to the issuer that minted it, and `--client-name` asks
 * for one of its own, so each (registration endpoint, client name) pair gets
 * its own file. Concurrent logins under different names then never rewrite
 * each other's entry; two racing under the same name can each register, which
 * costs one extra registration and nothing else. Files are written with the
 * same 0600 permissions as credentials.json because a registration can carry a
 * client secret.
 */
const OAUTH_CLIENTS_DIR = join(LOBU_CONFIG_DIR, "oauth-clients");

interface SavedRegistration {
  registrationEndpoint: string;
  clientName: string;
  clientId: string;
  clientSecret?: string;
}

function registrationFile(
  registrationEndpoint: string,
  clientName: string
): string {
  const key = createHash("sha256")
    .update(JSON.stringify([registrationEndpoint, clientName]))
    .digest("hex");
  return join(OAUTH_CLIENTS_DIR, `${key}.json`);
}

/** A missing or unreadable file means no registration: the cost is one new one. */
export async function loadOAuthClient(
  registrationEndpoint: string,
  clientName: string
): Promise<RegisteredClient | null> {
  let saved: Partial<SavedRegistration>;
  try {
    saved = JSON.parse(
      await readFile(
        registrationFile(registrationEndpoint, clientName),
        "utf-8"
      )
    ) as Partial<SavedRegistration>;
  } catch {
    return null;
  }
  if (
    saved?.registrationEndpoint !== registrationEndpoint ||
    saved.clientName !== clientName ||
    typeof saved.clientId !== "string" ||
    saved.clientId === ""
  ) {
    return null;
  }
  return typeof saved.clientSecret === "string" && saved.clientSecret !== ""
    ? { clientId: saved.clientId, clientSecret: saved.clientSecret }
    : { clientId: saved.clientId };
}

/** Save a registration for later logins, or forget it when `client` is null. */
export async function saveOAuthClient(
  registrationEndpoint: string,
  clientName: string,
  client: RegisteredClient | null
): Promise<void> {
  const file = registrationFile(registrationEndpoint, clientName);
  if (!client) {
    await rm(file, { force: true });
    return;
  }
  const saved: SavedRegistration = {
    registrationEndpoint,
    clientName,
    clientId: client.clientId,
    ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
  };
  await atomicWriteFile(file, JSON.stringify(saved, null, 2));
}
