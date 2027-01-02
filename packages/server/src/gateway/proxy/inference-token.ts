import { INFERENCE_RUN_SCOPE } from "../../auth/oauth/scopes.js";
import { authenticatePat } from "../../auth/pat-auth.js";
import { getDb } from "../../db/client.js";

/**
 * The provider endpoints an `inference:run` token may call, by proxy slug. The
 * checks below are provider-neutral; adding a provider is a product decision.
 */
const INFERENCE_ROUTES: Readonly<Record<string, string>> = {
  "openai-codex": "/codex/responses",
};

interface InferenceTokenRequest {
  /** Path below `/api/proxy`, still percent-encoded. */
  path: string;
  search: string;
  method: string;
  readBody: () => Promise<string>;
  providerIdOf: (slug: string) => string | undefined;
}

interface InferenceTokenGrant {
  ok: true;
  tokenId: string;
  userId: string;
  organizationId: string;
  agentId: string;
  slug: string;
  providerId: string;
  model: string;
  forwardPath: string;
  body: string;
}

interface InferenceTokenRefusal {
  ok: false;
  status: 400 | 401 | 403;
  code: string;
  message: string;
}

const refuse = (
  status: InferenceTokenRefusal["status"],
  code: string,
  message: string
): InferenceTokenRefusal => ({ ok: false, status, code, message });

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * Decide whether a personal access token may make this model call. The token,
 * not the URL, says who is calling and where: the URL must name the same person
 * and workspace, an agent of that workspace, and a model that agent lists.
 */
export async function authorizeInferenceToken(
  bearer: string,
  request: InferenceTokenRequest
): Promise<InferenceTokenGrant | InferenceTokenRefusal> {
  const sql = getDb();
  const auth = await authenticatePat(sql, bearer, { acceptInference: true });
  if (!auth.ok) return refuse(auth.status, auth.error, auth.error_description);
  if (!auth.scopes.includes(INFERENCE_RUN_SCOPE)) {
    return refuse(403, "insufficient_scope", `This token does not carry ${INFERENCE_RUN_SCOPE}.`);
  }

  const match = /^\/([^/]+)\/a\/([^/]+)\/o\/([^/]+)\/u\/([^/]+)(\/.*)$/.exec(request.path);
  const slug = match?.[1];
  const providerId = slug && request.providerIdOf(slug);
  const forwardPath = match?.[5];
  if (
    !match ||
    !slug ||
    !providerId ||
    !Object.hasOwn(INFERENCE_ROUTES, slug) ||
    forwardPath !== INFERENCE_ROUTES[slug] ||
    request.search ||
    request.method !== "POST"
  ) {
    return refuse(403, "route_not_allowed", "This token cannot call this provider endpoint.");
  }
  const agentId = decodeSegment(match[2]!);
  if (
    !agentId ||
    decodeSegment(match[3]!) !== auth.organizationId ||
    decodeSegment(match[4]!) !== auth.userId
  ) {
    return refuse(403, "forbidden", "This token belongs to a different person or workspace.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.readBody());
  } catch {
    return refuse(400, "invalid_body", "The request body must be JSON.");
  }
  const model = (parsed as { model?: unknown } | null)?.model;
  if (typeof model !== "string" || !model) {
    return refuse(400, "invalid_model", "The request body must name a model.");
  }

  // An empty list means "any model" for an agent run; a token needs an explicit one.
  const [agent] = await sql<{ models: unknown }>`
    SELECT models FROM agents
    WHERE organization_id = ${auth.organizationId} AND id = ${agentId}
  `;
  const listed = Array.isArray(agent?.models) ? agent.models : [];
  if (!listed.includes(`${providerId}/${model}`)) {
    return refuse(403, "model_not_allowed", "This agent does not exist or does not list this model.");
  }

  return {
    ok: true,
    tokenId: auth.patInfo.clientId.replace(/^pat_/, ""),
    userId: auth.userId,
    organizationId: auth.organizationId,
    agentId,
    slug,
    providerId,
    model,
    forwardPath,
    // Re-encoded so the provider reads exactly the model checked above, even if
    // the original body repeated the key.
    body: JSON.stringify(parsed),
  };
}
