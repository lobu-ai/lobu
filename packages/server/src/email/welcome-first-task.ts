/**
 * The first task a welcome email points at. A new workspace has no
 * connections yet, so Home shows its "memory" first task
 * (packages/owletto/src/components/agents/first-prompts.tsx); the email asks
 * for the same thing.
 */
export const FIRST_TASK_PROMPT =
  'Save what you know about me and my current work to Lobu, so my other assistants know it too. Show me what you saved.';

const FIRST_TASK_GUIDANCE =
  'Draw on this conversation and anything the user has told you. Propose a short list first and confirm it with the user before saving. Save each item to Lobu, then read them back from Lobu and show where each is stored.';

export interface SignupAssistant {
  label: string;
  promptUrl: (prompt: string) => string;
}

/**
 * Assistants keyed by the host of the OAuth redirect_uri they registered.
 * The host is the structural signal; client_name is free text a client picks.
 */
const ASSISTANTS_BY_REDIRECT_HOST: Record<string, SignupAssistant> = {
  'chatgpt.com': {
    label: 'ChatGPT',
    promptUrl: (prompt) => `https://chatgpt.com/?q=${encodeURIComponent(prompt)}`,
  },
  'claude.ai': {
    label: 'Claude',
    promptUrl: (prompt) => `https://claude.ai/new?q=${encodeURIComponent(prompt)}`,
  },
};

const OAUTH_AUTHORIZATION_PATHS = new Set(['/oauth/consent', '/oauth/authorize']);
const MAX_CALLBACK_DEPTH = 4;

function parseUrl(raw: string, base: string): URL | null {
  try {
    return new URL(raw, base);
  } catch {
    return null;
  }
}

/**
 * The assistant whose OAuth authorization sent this person to sign up, read
 * from the signup's callback URL. Sign-in from an MCP client lands on
 * `/oauth/consent?redirect_uri=…`, which the login page carries as the
 * callback (possibly nested in another `callbackURL`). Returns null for any
 * other signup. The callback is user-supplied, so this only picks email copy.
 */
export function signupAssistantFromCallback(
  callbackUrl: string | null | undefined,
  baseUrl: string
): SignupAssistant | null {
  let raw = callbackUrl ?? null;
  for (let depth = 0; raw && depth < MAX_CALLBACK_DEPTH; depth++) {
    const url = parseUrl(raw, baseUrl);
    if (!url) return null;
    const path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    if (OAUTH_AUTHORIZATION_PATHS.has(path)) {
      const redirect = parseUrl(url.searchParams.get('redirect_uri') ?? '', 'invalid:');
      if (!redirect || redirect.protocol !== 'https:') return null;
      return ASSISTANTS_BY_REDIRECT_HOST[redirect.hostname] ?? null;
    }
    raw = url.searchParams.get('callbackURL') ?? url.searchParams.get('callbackUrl');
  }
  return null;
}

/** The prompt an assistant link pre-fills, scoped to the new workspace. */
export function firstTaskAgentPrompt(workspaceSlug: string | null): string {
  return [
    FIRST_TASK_PROMPT,
    ...(workspaceSlug ? [`Use my Lobu workspace ${JSON.stringify(workspaceSlug)}.`] : []),
    FIRST_TASK_GUIDANCE,
  ].join('\n\n');
}
