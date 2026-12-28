import { getDb } from '../../db/client';
import { resolveBaseUrl } from '../base-url';
import { OAuthProvider } from '../oauth/provider';
import { noteTokenHolder } from './access';

/**
 * Record who holds a token that a route checked through `/oauth/userinfo`,
 * which names the person but not the workspaces the token covers.
 */
export async function noteBearerHolder(request: Request, token: string): Promise<void> {
  const info = await new OAuthProvider(getDb(), resolveBaseUrl({ request })).verifyAccessToken(token);
  if (info?.userId) noteTokenHolder({ ...info, userId: info.userId });
}
