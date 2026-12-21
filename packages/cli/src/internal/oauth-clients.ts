import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "@lobu/core";
import lockfile from "proper-lockfile";
import { LOBU_CONFIG_DIR } from "./context.js";
import type { RegisteredClient } from "./oauth.js";

/**
 * OAuth client registrations (RFC 7591) `lobu login` has made on this machine.
 *
 * They live apart from credentials.json because `lobu logout` deletes the
 * login, and a login that registered a new client every time left each old
 * registration on the workspace's Agents page as a disconnected app. A
 * registration belongs to the server that minted it, and `--client-name` asks
 * for one of its own, so each (server origin, client name) pair gets its own
 * file, written by atomic rename with the same 0600 permissions as
 * credentials.json because a registration can carry a client secret. The file
 * also records the registration endpoint discovery returned; a server that
 * moves it gets a fresh registration.
 */
const OAUTH_CLIENTS_DIR = join(LOBU_CONFIG_DIR, "oauth-clients");

interface SavedRegistration {
  registrationEndpoint: string;
  clientName: string;
  clientId: string;
  clientSecret?: string;
}

/** `server` is the origin login fetched discovery from (the context URL's). */
function registrationFile(server: string, clientName: string): string {
  const key = createHash("sha256")
    .update(JSON.stringify([server, clientName]))
    .digest("hex");
  return join(OAUTH_CLIENTS_DIR, `${key}.json`);
}

/**
 * The registration saved for this server and client name, else a new one from
 * `register`, saved before returning. Pass `rejected` once the issuer refused
 * that client: it is replaced only if it is still the saved one, so a login
 * whose rejection arrives late reuses another login's replacement instead of
 * registering over it. A failed `register` leaves the saved file untouched.
 *
 * Concurrent logins for the same file serialize here, so they register once.
 * The lock covers only this cache step, never the wait for the user.
 */
export async function savedOrNewOAuthClient(params: {
  server: string;
  registrationEndpoint: string;
  clientName: string;
  register: () => Promise<RegisteredClient>;
  rejected?: RegisteredClient;
}): Promise<RegisteredClient> {
  const { registrationEndpoint, clientName, rejected } = params;
  const file = registrationFile(params.server, clientName);
  await mkdir(OAUTH_CLIENTS_DIR, { recursive: true, mode: 0o700 });
  let release: () => Promise<void>;
  try {
    // The ensure-deps-installed lock timing, with the runtime-components stale
    // window so a crashed holder's lock expires inside the 60s retry budget.
    release = await lockfile.lock(file, {
      realpath: false,
      stale: 60_000,
      update: 10_000,
      retries: { retries: 300, minTimeout: 200, maxTimeout: 200 },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
    throw new Error(
      "Another `lobu login` on this machine is still registering with this server. Try again in a minute."
    );
  }
  try {
    const saved = await loadOAuthClient(file, registrationEndpoint, clientName);
    if (saved && saved.clientId !== rejected?.clientId) return saved;
    const client = await params.register();
    const entry: SavedRegistration = {
      registrationEndpoint,
      clientName,
      clientId: client.clientId,
      ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
    };
    await atomicWriteFile(file, JSON.stringify(entry, null, 2));
    return client;
  } finally {
    await release();
  }
}

/** A missing or unreadable file means no registration: the cost is one new one. */
async function loadOAuthClient(
  file: string,
  registrationEndpoint: string,
  clientName: string
): Promise<RegisteredClient | null> {
  let saved: Partial<SavedRegistration>;
  try {
    saved = JSON.parse(
      await readFile(file, "utf-8")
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
