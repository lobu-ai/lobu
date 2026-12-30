import { createGatewayClient } from "@lobu/plugin-toolkit";

interface AudioProviderSuggestions {
  providerDisplayList: string;
  available: boolean | null;
}

const UNKNOWN_SUGGESTIONS: AudioProviderSuggestions = {
  providerDisplayList: "",
  available: null,
};

const KNOWN_PROVIDER_LABELS: Record<string, string> = {
  chatgpt: "ChatGPT/OpenAI",
  openai: "OpenAI",
};

function normalizeProviderId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return value ? value : null;
}

function normalizeProviderName(providerId: string, rawName: unknown): string {
  if (typeof rawName === "string" && rawName.trim()) {
    return rawName.trim();
  }
  return KNOWN_PROVIDER_LABELS[providerId] || providerId;
}

function normalizeAudioProviderSuggestions(
  payload: unknown
): AudioProviderSuggestions {
  if (typeof payload !== "object" || payload === null) {
    return UNKNOWN_SUGGESTIONS;
  }

  const body = payload as {
    available?: unknown;
    provider?: unknown;
    providers?: unknown;
  };

  const names: string[] = [];
  const addName = (rawId: unknown, rawName: unknown) => {
    const providerId = normalizeProviderId(rawId);
    if (!providerId) return;
    const name = normalizeProviderName(providerId, rawName);
    if (!names.includes(name)) names.push(name);
  };

  if (Array.isArray(body.providers)) {
    for (const provider of body.providers) {
      if (typeof provider !== "object" || provider === null) continue;
      const entry = provider as { provider?: unknown; name?: unknown };
      addName(entry.provider, entry.name);
    }
  }
  addName(body.provider, undefined);

  return {
    providerDisplayList: names.join(", "),
    available: typeof body.available === "boolean" ? body.available : null,
  };
}

export async function fetchAudioProviderSuggestions(params: {
  gatewayUrl: string;
  workerToken: string;
  fetchFn?: typeof fetch;
}): Promise<AudioProviderSuggestions> {
  try {
    const response = await createGatewayClient({
      baseUrl: params.gatewayUrl,
      token: params.workerToken,
      fetchFn: params.fetchFn,
    }).request("/internal/audio/capabilities", {
      // Capability probing is best-effort; never block the agent turn on it.
      timeoutMs: 15_000,
    });
    if (!response.ok) {
      return UNKNOWN_SUGGESTIONS;
    }
    const payload = (await response.json()) as unknown;
    return normalizeAudioProviderSuggestions(payload);
  } catch {
    return UNKNOWN_SUGGESTIONS;
  }
}
