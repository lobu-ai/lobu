import type {
  Authentication,
  BeforeRequestMiddleware,
  Bundle,
  ZObject,
} from "zapier-platform-core";
import { lobuUrl, mcpResource } from "./lib/config.js";

/**
 * Read and write memory, plus the profile that lists the granted
 * workspaces. Lobu's consent screen lets the user pick those workspaces.
 */
const SCOPES = "mcp:read mcp:write profile:read";

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

async function requestToken(
  z: ZObject,
  grant: Record<string, string>
): Promise<TokenResponse> {
  const response = await z.request({
    url: lobuUrl("/oauth/token"),
    method: "POST",
    skipThrowForStatus: true,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: {
      ...grant,
      client_id: process.env.CLIENT_ID,
      client_secret: process.env.CLIENT_SECRET,
      resource: mcpResource(),
    },
  });
  const data = (response.data ?? {}) as TokenResponse;
  if (response.status >= 400 || !data.access_token) {
    const message = data.error_description ?? data.error ?? "unknown error";
    if (
      grant.grant_type === "refresh_token" &&
      data.error === "invalid_grant"
    ) {
      throw new z.errors.ExpiredAuthError(
        `Your Lobu connection has expired. Reconnect it. (${message})`
      );
    }
    throw new z.errors.Error(
      `Lobu did not issue a token: ${message}`,
      data.error ?? "token_error",
      response.status
    );
  }
  return data;
}

const getAccessToken = async (z: ZObject, bundle: Bundle) => {
  const data = await requestToken(z, {
    grant_type: "authorization_code",
    code: String(bundle.inputData.code),
    redirect_uri: String(bundle.inputData.redirect_uri),
    code_verifier: String(bundle.inputData.code_verifier),
  });
  return { access_token: data.access_token, refresh_token: data.refresh_token };
};

export const refreshAccessToken = async (z: ZObject, bundle: Bundle) => {
  const data = await requestToken(z, {
    grant_type: "refresh_token",
    refresh_token: String(bundle.authData.refresh_token),
  });
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? bundle.authData.refresh_token,
  };
};

const authorizeUrl = async (_z: ZObject, bundle: Bundle) => {
  const url = new URL(lobuUrl("/oauth/authorize"));
  url.search = new URLSearchParams({
    client_id: process.env.CLIENT_ID ?? "",
    redirect_uri: String(bundle.inputData.redirect_uri),
    state: String(bundle.inputData.state),
    response_type: "code",
    scope: SCOPES,
    resource: mcpResource(),
  }).toString();
  return url.href;
};

export type Profile = {
  sub: string;
  email?: string;
  name?: string;
  organizations?: Array<{
    id: string;
    slug: string;
    name: string;
    personal?: boolean;
  }>;
};

/** The signed-in user and the workspaces this connection was granted. */
export async function getProfile(z: ZObject): Promise<Profile> {
  const response = await z.request({ url: lobuUrl("/oauth/userinfo") });
  return response.data as Profile;
}

const test = (z: ZObject) => getProfile(z);

export const connectionLabel = async (_z: ZObject, bundle: Bundle) => {
  const { name, email } = bundle.inputData as unknown as Profile;
  if (name && email) return `${name} (${email})`;
  return email ?? name ?? "";
};

/** Sends the access token to Lobu, but never to the token endpoint. */
export const includeBearerToken: BeforeRequestMiddleware = (
  request,
  _z,
  bundle
) => {
  const token = bundle.authData?.access_token;
  if (token && request.url !== lobuUrl("/oauth/token")) {
    request.headers = { ...request.headers, Authorization: `Bearer ${token}` };
  }
  return request;
};

export default {
  type: "oauth2",
  test,
  connectionLabel,
  oauth2Config: {
    authorizeUrl,
    getAccessToken,
    refreshAccessToken,
    autoRefresh: true,
    enablePkce: true,
  },
} satisfies Authentication;
