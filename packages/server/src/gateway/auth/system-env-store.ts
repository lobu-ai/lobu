import { createLogger } from "@lobu/core";
import type { WritableSecretStore } from "../secrets/index.js";

const logger = createLogger("system-env-store");
const KEY_PREFIX = "system-env/";

/**
 * Secret-store-backed system environment variables.
 * Maintains an in-memory cache for synchronous resolution.
 */
export class SystemEnvStore {
  private cache: Map<string, string> = new Map();

  constructor(private readonly secretStore: WritableSecretStore) {}

  async listAll(): Promise<Record<string, string>> {
    const result: Record<string, string> = {};

    try {
      const entries = await this.secretStore.list(KEY_PREFIX);
      for (const entry of entries) {
        const value = await this.secretStore.get(entry.ref);
        if (value !== null) {
          result[entry.name.slice(KEY_PREFIX.length)] = value;
        }
      }
    } catch (error) {
      logger.error("Failed to list env vars", { error });
    }

    return result;
  }

  resolve(key: string): string | undefined {
    return this.cache.get(key) ?? process.env[key] ?? undefined;
  }

  async refreshCache(): Promise<void> {
    const all = await this.listAll();
    this.cache.clear();
    for (const [key, value] of Object.entries(all)) {
      this.cache.set(key, value);
    }
    logger.debug(`Loaded ${this.cache.size} system env vars into cache`);
  }
}
