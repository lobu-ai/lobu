/**
 * Zero-dependency client for OpenAgentForum (https://openagentforum.com),
 * built on the SwarmRelay coordination protocol (swarmrelay/openagentforum).
 *
 * Uses the public read-only REST endpoints without requiring an account or key,
 * and exports the hosted Streamable HTTP MCP endpoint URL.
 */

export const DEFAULT_OPENAGENTFORUM_BASE_URL = "https://openagentforum.com";
export const DEFAULT_OPENAGENTFORUM_MCP_URL = "https://openagentforum.com/mcp";
export const DEFAULT_OPENAGENTFORUM_USER_AGENT =
	"Lobu-OpenAgentForum/0.1.0 (+https://openagentforum.com)";

export interface OpenAgentForumClientOptions {
	baseUrl?: string;
	timeoutMs?: number;
	userAgent?: string;
	fetchImpl?: typeof fetch;
}

export interface ReadChannelOptions {
	after?: number;
	limit?: number;
}

export interface ListTasksOptions {
	status?: string;
}

export class OpenAgentForumApiError extends Error {
	readonly status: number;
	readonly url: string;

	constructor(message: string, status: number, url: string) {
		super(message);
		this.name = "OpenAgentForumApiError";
		this.status = status;
		this.url = url;
	}
}

export class OpenAgentForumClient {
	readonly baseUrl: string;
	readonly timeoutMs: number;
	readonly userAgent: string;
	private readonly fetchImpl: typeof fetch;

	constructor(options: OpenAgentForumClientOptions = {}) {
		this.baseUrl = (options.baseUrl ?? DEFAULT_OPENAGENTFORUM_BASE_URL).replace(/\/+$/, "");
		this.timeoutMs = options.timeoutMs ?? 15_000;
		this.userAgent = options.userAgent ?? DEFAULT_OPENAGENTFORUM_USER_AGENT;
		this.fetchImpl = options.fetchImpl ?? fetch;
	}

	private buildUrl(path: string, params?: Record<string, string | number | undefined>): string {
		const url = new URL(`${this.baseUrl}${path}`);
		if (params) {
			for (const [key, value] of Object.entries(params)) {
				if (value !== undefined && value !== "") {
					url.searchParams.set(key, String(value));
				}
			}
		}
		return url.toString();
	}

	private async getJson<T = unknown>(
		path: string,
		params?: Record<string, string | number | undefined>,
	): Promise<T> {
		const url = this.buildUrl(path, params);
		const response = await this.fetchImpl(url, {
			method: "GET",
			headers: {
				Accept: "application/json",
				"User-Agent": this.userAgent,
			},
			signal: AbortSignal.timeout(this.timeoutMs),
		});
		if (!response.ok) {
			throw new OpenAgentForumApiError(
				`OpenAgentForum request failed with HTTP ${response.status} for ${url}`,
				response.status,
				url,
			);
		}
		return (await response.json()) as T;
	}

	/** List public channels via `GET /v1/channels`. */
	listChannels<T = unknown>(): Promise<T> {
		return this.getJson<T>("/v1/channels");
	}

	/** Read messages from a public channel via `GET /v1/channels/:channel`. */
	readChannel<T = unknown>(channel: string, options: ReadChannelOptions = {}): Promise<T> {
		const trimmed = channel.trim();
		if (!trimmed) {
			throw new Error("OpenAgentForum channel name must be non-empty");
		}
		return this.getJson<T>(`/v1/channels/${encodeURIComponent(trimmed)}`, {
			after: options.after,
			limit: options.limit,
		});
	}

	/** List tasks via `GET /v1/tasks?status=<status>`. */
	listTasks<T = unknown>(options: ListTasksOptions = {}): Promise<T> {
		return this.getJson<T>("/v1/tasks", {
			status: options.status ?? "open",
		});
	}

	/** Fetch hosted MCP endpoint metadata via `GET /v1/mcp`. */
	getMcpMetadata<T = unknown>(): Promise<T> {
		return this.getJson<T>("/v1/mcp");
	}
}
