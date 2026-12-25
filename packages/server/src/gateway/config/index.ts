#!/usr/bin/env bun

import { createLogger, getOptionalEnv, getRequiredEnv } from "@lobu/core";
import { normalizePublicGatewayUrl } from "../../utils/public-origin.js";

const logger = createLogger("cli-config");

/** Recursively makes all properties optional */
type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends (infer U)[]
    ? U[]
    : T[P] extends object
      ? DeepPartial<T[P]>
      : T[P];
};

/**
 * Agent configuration passed programmatically via GatewayConfig.
 * Used in embedded mode to provision agents at startup without API calls.
 */
export interface AgentConfig {
  id: string;
  name: string;
  description?: string;
  identityMd?: string;
  soulMd?: string;
  userMd?: string;
  providers?: Array<{
    id: string;
    model?: string;
    key?: string;
    secretRef?: string;
  }>;
  connections?: Array<{ type: string; config: Record<string, string> }>;
  skills?: { enabled?: string[]; mcp?: Record<string, any> };
  network?: { allowed?: string[]; denied?: string[] };
  nixPackages?: string[];
}

/**
 * Complete gateway configuration - single source of truth
 * Platform-specific configs (like Slack) are built separately
 */
export interface GatewayConfig {
  agents?: AgentConfig[];
  anthropicProxy: {
    anthropicBaseUrl?: string;
  };
  mcp: {
    publicGatewayUrl: string;
  };
  auth: {
    /** OIDC issuer used to validate external/service tokens. */
    issuerUrl?: string;
  };
  secrets: {
    /** Read-only AWS Secrets Manager backend for `aws-sm://` refs. */
    aws: {
      region?: string;
    };
  };
}

/**
 * Derive the internal gateway URL for worker→gateway communication.
 * Embedded workers are subprocesses on the same host; the gateway is
 * served by `@lobu/server` on `PORT` under the `/lobu` mount.
 * `DISPATCHER_URL` is honoured if set so a caller can override (e.g. a
 * separate network namespace).
 */
export function getInternalGatewayUrl(): string {
  if (process.env.DISPATCHER_URL) {
    return process.env.DISPATCHER_URL;
  }
  const port = process.env.PORT || process.env.GATEWAY_PORT || "8787";
  return `http://127.0.0.1:${port}/lobu`;
}

/**
 * Loopback origin for org-scoped LOBU memory MCP endpoints (`/mcp/:orgSlug`).
 * Derived from {@link getInternalGatewayUrl} so PORT / DISPATCHER_URL are the
 * single source of truth — never PUBLIC_GATEWAY_URL / the public ingress.
 */
export function getLobuMemoryUpstreamOrigin(): string {
  return new URL(getInternalGatewayUrl()).origin;
}

/** Deep-merge utility: merges source into target, recursing into plain objects */
function deepMerge<T extends Record<string, any>>(
  target: T,
  source: Partial<T>
): T {
  const result = { ...target };
  for (const key of Object.keys(source) as (keyof T)[]) {
    const srcVal = source[key];
    if (srcVal === undefined) continue;
    const tgtVal = result[key];
    if (
      tgtVal &&
      srcVal &&
      typeof tgtVal === "object" &&
      typeof srcVal === "object" &&
      !Array.isArray(tgtVal) &&
      !Array.isArray(srcVal)
    ) {
      result[key] = deepMerge(tgtVal as any, srcVal as any);
    } else {
      result[key] = srcVal as T[keyof T];
    }
  }
  return result;
}

/**
 * Build complete gateway configuration from environment variables,
 * optionally deep-merged with explicit overrides.
 *
 * @param overrides - Partial config that takes precedence over env vars.
 *   Useful for embedded mode where the host provides config programmatically.
 */
export function buildGatewayConfig(
  overrides?: DeepPartial<GatewayConfig>
): GatewayConfig {
  for (const key of ["ALLOWED_TOOLS", "DISALLOWED_TOOLS"]) {
    if (process.env[key]?.trim()) {
      throw new Error(`${key} was removed. Configure action permissions in Settings → Policies.`);
    }
  }
  logger.debug("Building gateway configuration from environment variables");

  // DATABASE_URL is required; the queue / cache / probe paths read it directly
  // from process.env, so we just assert it's present here and let the rest of
  // the runtime trust the env.
  getRequiredEnv("DATABASE_URL");

  const publicGatewayUrlRaw = getOptionalEnv("PUBLIC_GATEWAY_URL", "");
  const publicGatewayUrl = publicGatewayUrlRaw
    ? normalizePublicGatewayUrl(publicGatewayUrlRaw)
    : "";
  const config: GatewayConfig = {
    anthropicProxy: {
      anthropicBaseUrl:
        process.env.SECRET_PROXY_UPSTREAM_URL || process.env.ANTHROPIC_BASE_URL,
    },
    mcp: {
      publicGatewayUrl,
    },
    auth: {
      issuerUrl: getOptionalEnv("EXTERNAL_AUTH_ISSUER_URL", undefined),
    },
    secrets: {
      aws: {
        region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
      },
    },
  };

  logger.debug("Gateway configuration built successfully");

  if (overrides) {
    return deepMerge(config, overrides as Partial<GatewayConfig>);
  }

  return config;
}
