/**
 * X (Twitter) Connector
 *
 * Supports two auth modes:
 * - OAuth 2.0 user context against the X API v2 (preferred when a token is
 *   available — the ToS-compliant path).
 * - A separate, verified browser connection through the paired Owletto Chrome
 *   extension. Mirrors the LinkedIn connector: we attach the CDP Network domain
 *   in the user's signed-in x.com tab via the extension's `chrome.*` action
 *   dispatcher, drive scroll pagination, and parse the GraphQL responses the
 *   page emits. No Playwright, cookie cache, or `--remote-debugging-port` plumbing.
 *
 * Browser access requires a verified browser-authenticated connection.
 * An OAuth connection does not gain browser access from a device pin; API
 * failures stay on the OAuth path when no browser grant is available.
 *
 * Feeds:
 *   - tweets:        search by query or track a handle (API v2 or extension search)
 *   - my_tweets:     authenticated user's posts and replies (API v2 or extension)
 *   - liked_tweets:  posts the user has liked (API v2 or signed-in extension backfill)
 *   - following:     accounts the connected account follows (extension only);
 *                    links each to a person, or a company for X Verified
 *                    Organizations, walking the list across runs by cursor
 *   - bookmarks:        posts the user has bookmarked (API v2 or extension)
 *   - direct_messages:  1:1 and group DMs (OAuth API; extension fallback on /messages)
 *   - live_messages:    DMs read live from the signed-in browser without importing
 *                    history; Automations subscribe to `message.created` and can
 *                    answer through `send_message`
 *   - notifications:   signed-in All timeline; metadata-only sync, explicit source reads
 *   - following_timeline: live chronological Following timeline (OAuth API,
 *                    source reads only; does not import tweet events)
 *   - home_feed:        personalized x.com home timeline (extension only — the
 *                    API does not expose the algorithmic "For you" timeline;
 *                    read via content-script scrape because CDP network capture
 *                    blocks the feed from rendering, same as LinkedIn home_feed)
 */

import {
	type ActionContext,
	type ActionResult,
	assertNoMatch,
	assertNoOffsetPaging,
	assertNoSort,
	assertNoWindow,
	buildInjectHandoffBannerExpression as buildSharedHandoffBannerExpression,
	type ChromeActionDispatcher,
	ConnectorRuntime,
	calculateEngagementScore,
	createHttpClient,
	type EntityTraitSpec,
	type EventAttributionRule,
	type EventAttributionTargetSpec,
	type EventEnvelope,
	extensionDomScrape,
	extensionNetworkSync,
	type FeedObserveContext,
	type FeedReadContext,
	type FeedReadResult,
	type HttpClient,
	HttpStatusError,
	paginateByCursor,
	type RuntimeConnectorDefinition,
	requireBrowser,
	type SyncContext,
	type SyncResult,
	truncateHandoffReason as truncateSharedHandoffReason,
} from "@lobu/connector-sdk";
import {
	draftPageKitExpression,
	prepareActivatedDraft,
} from "./page-activated-draft.js";
import { inertScriptArgument } from "./inert-script-argument.js";
import { xDirectMessagesProgram } from "./x-dm-adapter.js";
import { parseXHandleInput, setXFollow, setXLike } from "./x-like-follow.js";

/** What one X sync gathers before it is committed. */
type XSyncPage = {
	events: EventEnvelope[];
	checkpoint: Record<string, unknown>;
	metadata?: SyncResult["metadata"];
};

import { normalizeXHandle, X_IDENTITY } from "./x-identity.js";

export function xGraphqlInterceptPattern(
	operation:
		| "Search"
		| "UserTweets"
		| "UserOriginals"
		| "Bookmark"
		| "DM"
		| "Dm"
		| "Message"
		| "Inbox",
): { regex: string } {
	// X query ids use the URL-safe alphabet, including hyphens.
	return { regex: `/i/api/graphql/[A-Za-z0-9_-]+/.*${operation}` };
}

/** OAuth scopes needed per feed for the API path (not used to pause browser-capable feeds). */
const X_OAUTH_FEED_SCOPES: Record<string, readonly string[]> = {
	tweets: ["tweet.read", "users.read"],
	my_tweets: ["tweet.read", "users.read"],
	liked_tweets: ["like.read", "tweet.read", "users.read"],
	bookmarks: ["bookmark.read", "tweet.read", "users.read"],
	direct_messages: ["dm.read", "tweet.read", "users.read"],
};

// ── Types ──────────────────────────────────────────────────────

interface XCheckpoint {
	last_tweet_id?: string;
	last_timestamp?: Date | string;
	last_dm_event_id?: string;
	likes_backfill_cursor?: string;
	likes_backfill_status?: XLikesBackfillStatus;
	likes_backfill_pages?: number;
	likes_oldest_tweet_id?: string;
	likes_oldest_timestamp?: Date | string;
	likes_backfill_completed_at?: Date | string;
	/** Following walk position; absent when the next run starts at the top. */
	following_cursor?: string;
	following_walk_completed_at?: Date | string;
}

type XLikesBackfillStatus = "in_progress" | "complete";

interface XMediaAttachment {
	kind: "image" | "video" | "animated_gif";
	url: string;
	preview_url?: string;
	mime_type?: string;
	alt_text?: string;
	width?: number;
	height?: number;
	duration_ms?: number;
	media_key?: string;
	variants?: Array<{
		url: string;
		mime_type?: string;
		bitrate?: number;
	}>;
}

interface XExpandedUrl {
	url: string;
	expanded_url?: string;
	display_url?: string;
}

interface XTweet {
	id: string;
	text: string;
	username: string;
	authorId?: string;
	authorDisplayName?: string;
	/** Profile photo URL (pbs.twimg.com) as X rendered it for this tweet. */
	authorAvatarUrl?: string;
	likes: number;
	retweets: number;
	replies: number;
	quotes: number;
	publishedAt: Date;
	isRetweet: boolean;
	isReply: boolean;
	isQuote: boolean;
	conversationId?: string;
	inReplyToId?: string;
	quotedTweetId?: string;
	repostedTweetId?: string;
	attachments?: XMediaAttachment[];
	urls?: XExpandedUrl[];
	likedByUserId?: string;
	likedByHandle?: string;
	likedByDisplayName?: string;
	/** True for promoted/ad tweets — dropped before emit, like LinkedIn's "Promoted" filter. */
	promoted?: boolean;
}

interface XDmMessage {
	id: string;
	text: string;
	senderId: string;
	senderHandle: string;
	senderName?: string;
	conversationId: string;
	isGroup: boolean;
	fromMe: boolean;
	participantId?: string;
	participantHandle?: string;
	participantName?: string;
	publishedAt: Date;
}

interface XApiTweetRecord {
	id: string;
	text?: string;
	author_id?: string;
	created_at?: string;
	conversation_id?: string;
	public_metrics?: {
		like_count?: number;
		retweet_count?: number;
		reply_count?: number;
		quote_count?: number;
	};
	referenced_tweets?: Array<{ type?: string; id?: string }>;
}

interface XApiUserRecord {
	id: string;
	username?: string;
	name?: string;
}

interface XApiListResponse {
	data?: XApiTweetRecord[];
	includes?: {
		users?: XApiUserRecord[];
	};
	meta?: {
		next_token?: string;
		result_count?: number;
	};
	errors?: Array<{ detail?: string; message?: string }>;
}

interface XTimelinePage {
	tweets: XTweet[];
	bottomCursor?: string;
	recognized: boolean;
	owner?: {
		id?: string;
		handle?: string;
		displayName?: string;
	};
	errors: string[];
}

interface XApiDmEventRecord {
	id: string;
	text?: string;
	created_at?: string;
	sender_id?: string;
	dm_conversation_id?: string;
	event_type?: string;
}

interface XApiDmListResponse {
	data?: XApiDmEventRecord[];
	includes?: {
		users?: XApiUserRecord[];
	};
	meta?: {
		next_token?: string;
		result_count?: number;
	};
	errors?: Array<{ detail?: string; message?: string }>;
}

/** x.com origins the dispatched chrome actions are allowed to touch. */
const X_ALLOWED_ORIGINS = ["x.com", "*.x.com", "twitter.com", "*.twitter.com"];
const X_LIKES_INTERCEPT_PATTERN = "/i/api/graphql/[^/]+/[^?]*Like";
// Exactly the `Following` operation; `Followers` and `FollowersYouKnow` differ.
const X_FOLLOWING_INTERCEPT_PATTERN = "/i/api/graphql/[^/]+/Following\\?";
const X_RESPONSE_SHAPE_MAX_PATHS = 20;
const X_RESPONSE_SHAPE_MAX_DEPTH = 6;
const X_RESPONSE_SHAPE_MAX_SAMPLES = 3;

/**
 * Link tweet-like X events to `person` rows via immutable `x_user_id` + `x_handle`.
 * Match-only by default (like Gmail): identities accrete onto existing contacts,
 * but we do not mint a person per random timeline author.
 */
const X_PERSON_AUTHOR_TARGET: EventAttributionTargetSpec = {
	entityType: "person",
	titlePath: "metadata.author_name",
	identities: [
		{
			namespace: X_IDENTITY.USER_ID,
			eventPath: "metadata.author_id",
			primary: true,
		},
		{ namespace: X_IDENTITY.HANDLE, eventPath: "metadata.author_handle" },
	],
};

const X_PERSON_AUTHOR_TRAITS: Record<string, EntityTraitSpec> = {
	x_handle: {
		eventPath: "metadata.author_handle",
		mergeStrategy: "prefer_non_empty",
	},
	x_display_name: {
		eventPath: "metadata.author_name",
		mergeStrategy: "prefer_non_empty",
	},
	last_x_interaction_at: {
		eventPath: "occurred_at",
		mergeStrategy: "overwrite",
	},
};

/** Mint/link the 1:1 DM counterparty (never the connected account itself). */
const X_PERSON_DM_COUNTERPARTY_TARGET: EventAttributionTargetSpec = {
	entityType: "person",
	createWhen: { path: "metadata.is_group", equals: false },
	titlePath: "metadata.participant_name",
	identities: [
		{
			namespace: X_IDENTITY.USER_ID,
			eventPath: "metadata.participant_id",
			primary: true,
		},
		{
			namespace: X_IDENTITY.HANDLE,
			eventPath: "metadata.participant_handle",
		},
	],
};

const X_PERSON_DM_COUNTERPARTY_TRAITS: Record<string, EntityTraitSpec> = {
	x_handle: {
		eventPath: "metadata.participant_handle",
		mergeStrategy: "prefer_non_empty",
	},
	x_display_name: {
		eventPath: "metadata.participant_name",
		mergeStrategy: "prefer_non_empty",
	},
	last_x_dm_at: {
		eventPath: "occurred_at",
		mergeStrategy: "overwrite",
	},
};

const X_TWEET_AUTHOR_ATTRIBUTIONS: EventAttributionRule[] = [
	{
		role: "authored_by",
		autoCreate: false,
		target: X_PERSON_AUTHOR_TARGET,
		traits: X_PERSON_AUTHOR_TRAITS,
	},
];

/**
 * Home-timeline authors stay link-only unless the connection turns on
 * `create_authors`. The setting is stamped on each event at sync time, so the
 * gate reads it per event and every other tweet feed keeps link-only authors.
 */
const X_HOME_FEED_AUTHOR_ATTRIBUTIONS: EventAttributionRule[] = [
	{
		role: "authored_by",
		autoCreate: true,
		target: {
			...X_PERSON_AUTHOR_TARGET,
			createWhen: { path: "metadata.create_authors", equals: true },
		},
		traits: X_PERSON_AUTHOR_TRAITS,
	},
];

/**
 * A liked post has two people with different roles: the connected account that
 * performed the interaction, and the post author. Both are resolved into the
 * event's people graph inputs. Likes deliberately auto-create authors: this
 * feed is an explicit personal signal, not a random home-timeline impression.
 * A direct person-to-person edge is deliberately not declared here because a
 * bundled connector cannot require a workspace-specific relationship type.
 */
const X_LIKED_POST_ATTRIBUTIONS: EventAttributionRule[] = [
	{
		// Author first: the current flat read-time identity slot should keep the
		// content author, while the named resolver still retains both roles for
		// relationship materialization.
		name: "author",
		role: "authored_by",
		autoCreate: true,
		target: X_PERSON_AUTHOR_TARGET,
		traits: X_PERSON_AUTHOR_TRAITS,
	},
	{
		name: "liker",
		role: "performed_by",
		autoCreate: true,
		target: {
			entityType: "person",
			titlePath: "metadata.liked_by_name",
			identities: [
				{
					namespace: X_IDENTITY.USER_ID,
					eventPath: "metadata.liked_by_id",
					primary: true,
				},
				{
					namespace: X_IDENTITY.HANDLE,
					eventPath: "metadata.liked_by_handle",
				},
			],
		},
		traits: {
			x_handle: {
				eventPath: "metadata.liked_by_handle",
				mergeStrategy: "prefer_non_empty",
			},
			x_display_name: {
				eventPath: "metadata.liked_by_name",
				mergeStrategy: "prefer_non_empty",
			},
		},
	},
];

/** The followed account as a person or company, keyed on its immutable id. */
function xFollowedAccountTarget(
	entityType: "person" | "company",
	isOrganization: boolean,
): EventAttributionTargetSpec {
	return {
		entityType,
		createWhen: { path: "metadata.is_organization", equals: isOrganization },
		titlePath: "metadata.followed_name",
		identities: [
			{
				namespace: X_IDENTITY.USER_ID,
				eventPath: "metadata.followed_user_id",
				primary: true,
			},
			{ namespace: X_IDENTITY.HANDLE, eventPath: "metadata.followed_handle" },
		],
	};
}

const X_FOLLOWED_ACCOUNT_TRAITS: Record<string, EntityTraitSpec> = {
	x_handle: {
		eventPath: "metadata.followed_handle",
		mergeStrategy: "prefer_non_empty",
	},
	x_display_name: {
		eventPath: "metadata.followed_name",
		mergeStrategy: "prefer_non_empty",
	},
};

/**
 * A followed account is an explicit personal signal, so it is created on no
 * match: as a `company` when X marks it a Verified Organization (Business or
 * Government), otherwise as a `person`. Identity lookup is type-agnostic and
 * `createWhen` only gates create-on-miss, so an account already known under
 * either type is linked, never duplicated. The followed account comes first
 * so it keeps the event's flat `x_user_id` slot; the connected account is the
 * performer, as on liked posts.
 */
const X_FOLLOWING_ATTRIBUTIONS: EventAttributionRule[] = [
	{
		role: "about",
		autoCreate: true,
		target: xFollowedAccountTarget("person", false),
		traits: X_FOLLOWED_ACCOUNT_TRAITS,
	},
	{
		role: "about",
		autoCreate: true,
		target: xFollowedAccountTarget("company", true),
		traits: X_FOLLOWED_ACCOUNT_TRAITS,
	},
	{
		role: "performed_by",
		autoCreate: true,
		target: {
			entityType: "person",
			titlePath: "metadata.followed_by_name",
			identities: [
				{
					namespace: X_IDENTITY.USER_ID,
					eventPath: "metadata.followed_by_id",
					primary: true,
				},
				{
					namespace: X_IDENTITY.HANDLE,
					eventPath: "metadata.followed_by_handle",
				},
			],
		},
		traits: {
			x_handle: {
				eventPath: "metadata.followed_by_handle",
				mergeStrategy: "prefer_non_empty",
			},
		},
	},
];

const X_DM_COUNTERPARTY_ATTRIBUTIONS: EventAttributionRule[] = [
	{
		role: "authored_by",
		autoCreate: false,
		target: {
			entityType: "person",
			titlePath: "metadata.sender_name",
			identities: [
				{
					namespace: X_IDENTITY.USER_ID,
					eventPath: "metadata.sender_id",
					primary: true,
				},
				{
					namespace: X_IDENTITY.HANDLE,
					eventPath: "metadata.sender_handle",
					matchOnly: true,
				},
			],
		},
		traits: {
			x_handle: {
				eventPath: "metadata.sender_handle",
				mergeStrategy: "prefer_non_empty",
			},
			// Same trait key as X_PERSON_AUTHOR_TRAITS / DM counterparty — keep
			// person metadata vocabulary consistent across X attribution paths.
			x_display_name: {
				eventPath: "metadata.sender_name",
				mergeStrategy: "prefer_non_empty",
			},
		},
	},
	{
		role: "about",
		autoCreate: true,
		target: X_PERSON_DM_COUNTERPARTY_TARGET,
		traits: X_PERSON_DM_COUNTERPARTY_TRAITS,
	},
];

// ── Home-feed content-script scrape contract ────────────────────
//
// The personalized home timeline is the ONE feed that can't be read via
// network capture: attaching the CDP debugger stops the feed from rendering,
// so the GraphQL responses never arrive. Instead we drive the extension's
// `cs_scrape` op (a content script, no debugger) with a declarative selector
// config defined here.

/** A row produced by the extension's cs_scrape from HOME_FEED_SCRAPE_CONFIG. */
interface HomeFeedRow {
	id?: string;
	body?: string;
	author?: string;
	avatar_url?: string;
	status_path?: string;
	published_at?: string;
}

/** Where X holds a still-signed-in account it locked until a person completes its check. */
const X_ACCOUNT_CHECK_PATH = "/account/access";

// Relayed to the user as is. A locked account is still signed in, so this names
// X's check and its throw carries no sign-in code, which connector health would
// report as "needs sign-in".
const X_ACCOUNT_CHECK_MESSAGE =
	"X locked this account until a person completes its check at x.com/account/access. Open X in the Chrome profile paired with Lobu, finish the check, then retry.";

/** Pages X shows instead of the requested one, matched on a path segment boundary. */
const X_AUTH_WALL_PATHS = [
	"/login",
	"/i/flow/login",
	"/i/flow/signup",
	X_ACCOUNT_CHECK_PATH,
] as const;

/**
 * Selectors for the virtualized x.com/home DOM. These live here, not in the
 * extension — the scrape engine is site-agnostic.
 */
const HOME_FEED_SCRAPE_CONFIG = {
	scroll: { max: 8, stall: 3, waitMs: 1500 },
	loggedOutWhen: { pathRegex: `^(?:${X_AUTH_WALL_PATHS.join("|")})(?:/|$)` },
	rowSelector: 'article[data-testid="tweet"]',
	id: {
		source: "field",
		field: "status_path",
		regex: "/status/(\\d+)",
		group: 1,
	},
	requireFields: ["body", "status_path"],
	fields: {
		body: { selector: '[data-testid="tweetText"]', take: "text" },
		author: {
			selector: '[data-testid="User-Name"]',
			take: "text",
			firstLine: true,
		},
		// X only loads avatar images once the tab is visible, so a background
		// scrape can leave this empty. It is optional and never gates a row.
		avatar_url: {
			selector: '[data-testid="Tweet-User-Avatar"] img',
			take: "attr",
			attr: "src",
		},
		status_path: {
			selector: 'a[href*="/status/"]',
			take: "attr",
			attr: "href",
		},
		published_at: {
			selector: "time[datetime]",
			take: "attr",
			attr: "datetime",
		},
	},
} as const;

/** Pull @handle from a status permalink like `/alice/status/123`. */
export function parseUsernameFromStatusPath(statusPath: string): string {
	if (!statusPath) return "";
	const match = statusPath.match(/\/([^/]+)\/status\//);
	return match?.[1] ?? "";
}

/**
 * The home feed mixes in ads and suggestion noise. Drop them before emitting.
 */
export function isHomeFeedNoise(body: string): boolean {
	if (!body || body.trim().length < 5) return true;
	if (/\bPromoted\b/i.test(body.slice(0, 80))) return true;
	return false;
}

/** Map cs_scrape home-feed rows to XTweet objects for finalizeSyncResult. */
export function buildHomeFeedTweets(rows: HomeFeedRow[]): XTweet[] {
	const seen = new Set<string>();
	const tweets: XTweet[] = [];
	for (const row of rows) {
		if (!row?.id || !row.body || seen.has(row.id)) continue;
		if (isHomeFeedNoise(row.body)) continue;
		seen.add(row.id);
		const username =
			parseUsernameFromStatusPath(row.status_path ?? "") ||
			(row.author ?? "").replace(/^@+/, "").trim();
		const publishedAt = row.published_at
			? new Date(row.published_at)
			: new Date();
		tweets.push({
			id: row.id,
			text: row.body,
			username,
			...(row.avatar_url ? { authorAvatarUrl: row.avatar_url } : {}),
			likes: 0,
			retweets: 0,
			replies: 0,
			quotes: 0,
			publishedAt,
			isRetweet: false,
			isReply: false,
			isQuote: false,
		});
	}
	return tweets;
}

// ── Helpers ────────────────────────────────────────────────────

function normalizeHandle(input: string | undefined): string | null {
	if (!input) return null;
	const trimmed = input.trim().replace(/^@+/, "");
	if (!trimmed) return null;
	const match = trimmed.match(/^[A-Za-z0-9_]{1,15}/);
	return match?.[0] ?? null;
}

function buildSearchQuery(config: Record<string, unknown>): string {
	const explicitSearchQuery =
		typeof config.search_query === "string" ? config.search_query.trim() : "";
	if (explicitSearchQuery.length > 0) {
		return explicitSearchQuery;
	}

	const accountHandle = normalizeHandle(
		typeof config.account_handle === "string"
			? config.account_handle
			: undefined,
	);
	if (!accountHandle) {
		throw new Error("search_query or account_handle is required");
	}

	return `from:${accountHandle}`;
}

function normalizeMediaKind(
	type: string | undefined,
): XMediaAttachment["kind"] {
	if (type === "video" || type === "animated_gif") return type;
	return "image";
}

function buildApiTweet(
	tweet: XApiTweetRecord,
	usernameById: Map<string, string>,
	defaultUsername?: string,
): XTweet | null {
	if (!tweet.id || !tweet.text || !tweet.created_at) return null;

	const referenced = tweet.referenced_tweets ?? [];
	const publicMetrics = tweet.public_metrics ?? {};
	const inReplyToId = referenced.find((ref) => ref.type === "replied_to")?.id;
	const quotedTweetId = referenced.find((ref) => ref.type === "quoted")?.id;
	const repostedTweetId = referenced.find(
		(ref) => ref.type === "retweeted",
	)?.id;

	const authorId = tweet.author_id;
	const username = usernameById.get(authorId ?? "") ?? defaultUsername ?? "";

	return {
		id: tweet.id,
		text: tweet.text,
		username,
		authorId,
		likes: publicMetrics.like_count ?? 0,
		retweets: publicMetrics.retweet_count ?? 0,
		replies: publicMetrics.reply_count ?? 0,
		quotes: publicMetrics.quote_count ?? 0,
		publishedAt: new Date(tweet.created_at),
		isRetweet: referenced.some((ref) => ref.type === "retweeted"),
		isReply: Boolean(inReplyToId),
		isQuote: referenced.some((ref) => ref.type === "quoted"),
		conversationId: tweet.conversation_id,
		inReplyToId,
		quotedTweetId,
		repostedTweetId,
	};
}

function parseApiListResponse(
	json: XApiListResponse,
	defaultUsername?: string,
): XTweet[] {
	const users = json.includes?.users ?? [];
	const usernameById = new Map(
		users.map((user) => [user.id, user.username ?? ""]),
	);

	return (json.data ?? [])
		.map((tweet) => buildApiTweet(tweet, usernameById, defaultUsername))
		.filter((tweet): tweet is XTweet => tweet !== null);
}

function unwrapGraphqlTweetResult(result: any): any {
	return result?.__typename === "TweetWithVisibilityResults"
		? result.tweet
		: result;
}

function graphqlReferencedTweetId(result: any): string | undefined {
	const tweet = unwrapGraphqlTweetResult(result);
	const id = tweet?.rest_id ?? tweet?.legacy?.id_str;
	return id ? String(id) : undefined;
}

function extractGraphqlMedia(legacy: any): XMediaAttachment[] {
	const rows =
		legacy?.extended_entities?.media ?? legacy?.entities?.media ?? [];
	if (!Array.isArray(rows)) return [];
	return rows.flatMap((row: any) => {
		const rawVariants = Array.isArray(row?.video_info?.variants)
			? row.video_info.variants
			: [];
		const variants = rawVariants
			.filter(
				(variant: any) =>
					typeof variant?.url === "string" && variant.url.length > 0,
			)
			.map((variant: any) => ({
				url: variant.url,
				...(typeof variant.content_type === "string"
					? { mime_type: variant.content_type }
					: {}),
				...(typeof variant.bitrate === "number"
					? { bitrate: variant.bitrate }
					: {}),
			}));
		const playable = [...variants]
			.filter((variant) => variant.mime_type !== "application/x-mpegURL")
			.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0]?.url;
		const preview = row?.media_url_https ?? row?.media_url;
		const url = playable ?? preview;
		if (!url) return [];
		const original = row?.original_info;
		return [
			{
				kind: normalizeMediaKind(row?.type),
				url,
				...(preview ? { preview_url: preview } : {}),
				...(typeof row?.ext_alt_text === "string" && row.ext_alt_text
					? { alt_text: row.ext_alt_text }
					: {}),
				...(typeof original?.width === "number"
					? { width: original.width }
					: {}),
				...(typeof original?.height === "number"
					? { height: original.height }
					: {}),
				...(typeof row?.video_info?.duration_millis === "number"
					? { duration_ms: row.video_info.duration_millis }
					: {}),
				...(typeof row?.media_key === "string"
					? { media_key: row.media_key }
					: {}),
				...(variants.length > 0 ? { variants } : {}),
			},
		];
	});
}

function extractGraphqlUrls(legacy: any): XExpandedUrl[] {
	const rows = legacy?.entities?.urls;
	if (!Array.isArray(rows)) return [];
	return rows.flatMap((row: any) => {
		if (typeof row?.url !== "string" || row.url.length === 0) return [];
		return [
			{
				url: row.url,
				...(typeof row.expanded_url === "string"
					? { expanded_url: row.expanded_url }
					: {}),
				...(typeof row.display_url === "string"
					? { display_url: row.display_url }
					: {}),
			},
		];
	});
}

/** An X account as GraphQL `user_results.result` describes it. */
interface XGraphqlUser {
	id?: string;
	handle?: string;
	name?: string;
	description?: string;
	createdAt?: string;
	isBlueVerified?: boolean;
	/** X's organization/official verification, e.g. "Business" or "Government". */
	verifiedType?: string;
	profileImageShape?: string;
	avatarUrl?: string;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/**
 * Read one `user_results.result`. X moved the profile fields from `legacy`
 * into `core`, `verification` and `profile_bio`; both shapes are read.
 */
function extractGraphqlUser(result: any): XGraphqlUser {
	const id = result?.rest_id ?? result?.id;
	return {
		id: id ? String(id) : undefined,
		handle: optionalString(
			result?.core?.screen_name ?? result?.legacy?.screen_name,
		),
		name: optionalString(result?.core?.name ?? result?.legacy?.name),
		description: optionalString(
			result?.legacy?.description ?? result?.profile_bio?.description,
		),
		createdAt: optionalString(
			result?.core?.created_at ?? result?.legacy?.created_at,
		),
		isBlueVerified:
			typeof result?.is_blue_verified === "boolean"
				? result.is_blue_verified
				: undefined,
		verifiedType: optionalString(
			result?.verification?.verified_type ?? result?.legacy?.verified_type,
		),
		profileImageShape: optionalString(result?.profile_image_shape),
		avatarUrl: optionalString(result?.avatar?.image_url),
	};
}

/**
 * Extract one tweet from an x.com GraphQL `tweet_results.result` object.
 * Shared by the search and home-timeline parsers so both handle the same edge
 * cases: `TweetWithVisibilityResults` (limits on a tweet → nested `.tweet`),
 * the legacy/core nesting, and promoted-tweet detection.
 */
function extractTweetFromGraphqlResult(result: any): XTweet | null {
	if (!result || typeof result !== "object") return null;

	// TweetWithVisibilityResults wraps the real tweet under `.tweet`.
	const tweetNode = unwrapGraphqlTweetResult(result);
	const legacy = tweetNode?.legacy ?? result.legacy;
	const noteText =
		tweetNode?.note_tweet?.note_tweet_results?.result?.text ??
		result?.note_tweet?.note_tweet_results?.result?.text;
	const text = noteText ?? legacy?.full_text;
	if (!text) return null;

	const restId = legacy.id_str ?? tweetNode?.rest_id ?? result.rest_id;
	if (!restId) return null;

	const author = extractGraphqlUser(
		tweetNode?.core?.user_results?.result ?? result.core?.user_results?.result,
	);

	return {
		id: restId,
		text,
		username: author.handle ?? "",
		authorId: author.id,
		authorDisplayName: author.name,
		authorAvatarUrl: author.avatarUrl,
		likes: legacy.favorite_count ?? 0,
		retweets: legacy.retweet_count ?? 0,
		replies: legacy.reply_count ?? 0,
		quotes: legacy.quote_count ?? 0,
		publishedAt: new Date(legacy.created_at),
		isRetweet: !!legacy.retweeted_status_result,
		isReply: !!legacy.in_reply_to_status_id_str,
		isQuote: !!legacy.is_quote_status,
		conversationId: legacy.conversation_id_str,
		inReplyToId: legacy.in_reply_to_status_id_str,
		quotedTweetId: graphqlReferencedTweetId(
			tweetNode?.quoted_status_result?.result ??
				result?.quoted_status_result?.result,
		),
		repostedTweetId: graphqlReferencedTweetId(
			legacy?.retweeted_status_result?.result ??
				tweetNode?.retweeted_status_result?.result,
		),
		attachments: extractGraphqlMedia(legacy),
		urls: extractGraphqlUrls(legacy),
		promoted: Boolean(result.promotedMetadata ?? tweetNode?.promotedMetadata),
	};
}

/**
 * Iterate the `instructions[].entries[]` shape shared by x.com's GraphQL
 * timelines (search + home). Entries may be tweet items, conversation modules
 * (a root + its threaded replies), or cursors — we only want tweet items, and
 * recurse one level into module items. Promoted entries are dropped.
 */
export function extractTweetsFromInstructions(instructions: any[]): XTweet[] {
	const tweets: XTweet[] = [];
	if (!Array.isArray(instructions)) return tweets;

	for (const instruction of instructions) {
		const entries = instruction.entries ?? instruction.moduleItems ?? [];
		for (const entry of entries) {
			// Skip promoted entries by entryId prefix (promoted-tweet-…, promotedTweet-…).
			const entryId: string = entry?.entryId ?? "";
			if (/^promoted/i.test(entryId)) continue;

			// A single tweet item.
			const itemResult =
				entry?.content?.itemContent?.tweet_results?.result ??
				entry?.item?.itemContent?.tweet_results?.result;
			if (itemResult) {
				const tweet = extractTweetFromGraphqlResult(itemResult);
				if (tweet && !tweet.promoted) tweets.push(tweet);
				continue;
			}

			// A conversation module: a root tweet + threaded replies, each under
			// its own `item.itemContent.tweet_results.result`.
			const moduleItems = entry?.content?.items ?? entry?.items ?? [];
			if (Array.isArray(moduleItems)) {
				for (const modItem of moduleItems) {
					const modResult =
						modItem?.item?.itemContent?.tweet_results?.result ??
						modItem?.itemContent?.tweet_results?.result;
					const tweet = modResult && extractTweetFromGraphqlResult(modResult);
					if (tweet && !tweet.promoted) tweets.push(tweet);
				}
			}
		}
	}

	return tweets;
}

/** Parse x.com GraphQL SearchTimeline responses. */
export function parseBrowserSearchResponse(
	_url: string,
	json: unknown,
): XTweet[] {
	const data = json as any;
	const instructions =
		data?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions ??
		[];
	return extractTweetsFromInstructions(instructions);
}

function timelineInstructionCandidates(data: any): unknown[] {
	return [
		data?.data?.user?.result?.timeline_v2?.timeline?.instructions,
		data?.data?.user?.result?.timeline?.timeline?.instructions,
		data?.data?.bookmark_timeline_v2?.timeline?.instructions,
		data?.data?.bookmarks_timeline?.timeline?.instructions,
		data?.data?.viewer?.bookmarks_timeline?.timeline?.instructions,
	];
}

/**
 * Return bounded JSON key paths for diagnostics without retaining response
 * values. X response bodies can contain private timeline text, so parser
 * failures may report structure only — never values or the raw body.
 */
function summarizeXResponseShape(json: unknown): string {
	const paths: string[] = [];
	const seen = new Set<object>();

	const visit = (value: unknown, path: string, depth: number): void => {
		if (
			paths.length >= X_RESPONSE_SHAPE_MAX_PATHS ||
			depth >= X_RESPONSE_SHAPE_MAX_DEPTH ||
			value === null ||
			typeof value !== "object"
		) {
			return;
		}
		if (seen.has(value)) return;
		seen.add(value);

		if (Array.isArray(value)) {
			const arrayPath = `${path}[]`;
			paths.push(arrayPath);
			if (value.length > 0) visit(value[0], arrayPath, depth + 1);
			return;
		}

		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			if (!/^[A-Za-z0-9_]{1,64}$/.test(key)) continue;
			const nextPath = path ? `${path}.${key}` : key;
			paths.push(nextPath);
			if (paths.length >= X_RESPONSE_SHAPE_MAX_PATHS) return;
			visit((value as Record<string, unknown>)[key], nextPath, depth + 1);
		}
	};

	visit(json, "", 0);
	return paths.length > 0 ? paths.join(",") : "empty";
}

export function extractBottomCursor(instructions: any[]): string | undefined {
	if (!Array.isArray(instructions)) return undefined;
	for (const instruction of instructions) {
		const entries = [
			...(Array.isArray(instruction?.entries) ? instruction.entries : []),
			...(instruction?.entry ? [instruction.entry] : []),
			...(Array.isArray(instruction?.moduleItems)
				? instruction.moduleItems
				: []),
		];
		for (const entry of entries) {
			const content = entry?.content ?? entry?.item?.content ?? entry;
			const cursorType = content?.cursorType ?? content?.cursor_type;
			const value = content?.value ?? content?.cursorValue;
			if (
				typeof value === "string" &&
				value.length > 0 &&
				typeof cursorType === "string" &&
				cursorType.toLowerCase() === "bottom"
			) {
				return value;
			}
		}
	}
	return undefined;
}

/** The first non-empty known instruction array, else the first array. */
function timelineInstructions(data: any): any[] | undefined {
	const candidates = timelineInstructionCandidates(data);
	return (candidates.find(
		(candidate) => Array.isArray(candidate) && candidate.length > 0,
	) ?? candidates.find(Array.isArray)) as any[] | undefined;
}

function graphqlErrors(data: any): string[] {
	return Array.isArray(data?.errors)
		? data.errors.flatMap((error: any) => {
				const message = error?.message ?? error?.detail;
				return typeof message === "string" && message ? [message] : [];
			})
		: [];
}

export function parseBrowserTimelinePage(
	_url: string,
	json: unknown,
): XTimelinePage {
	const data = json as any;
	const instructions = timelineInstructions(data);
	const ownerResult = data?.data?.user?.result;
	const owner = ownerResult
		? {
				...(ownerResult.rest_id ? { id: String(ownerResult.rest_id) } : {}),
				...(ownerResult?.core?.screen_name || ownerResult?.legacy?.screen_name
					? {
							handle:
								ownerResult?.core?.screen_name ??
								ownerResult?.legacy?.screen_name,
						}
					: {}),
				...(ownerResult?.core?.name || ownerResult?.legacy?.name
					? {
							displayName: ownerResult?.core?.name ?? ownerResult?.legacy?.name,
						}
					: {}),
			}
		: undefined;
	const errors = graphqlErrors(data);
	return {
		tweets: instructions ? extractTweetsFromInstructions(instructions) : [],
		bottomCursor: instructions ? extractBottomCursor(instructions) : undefined,
		recognized: instructions !== undefined,
		owner,
		errors,
	};
}

/**
 * Parse x.com GraphQL timeline responses (profile tweets, likes, bookmarks).
 * Tries the common instruction-array shapes emitted by UserTweets, Likes, and
 * BookmarkTimeline endpoints.
 */
export function parseBrowserTimelineResponse(
	url: string,
	json: unknown,
): XTweet[] {
	return parseBrowserTimelinePage(url, json).tweets;
}

/** A followed account with the two fields an event cannot do without. */
type XFollowedUser = XGraphqlUser & { id: string; handle: string };

interface XFollowingPage {
	users: XFollowedUser[];
	/**
	 * Every account entry X sent, including unavailable ones. End of list is
	 * decided from these, not from the accounts that could be emitted.
	 */
	entryIds: string[];
	bottomCursor?: string;
	recognized: boolean;
	errors: string[];
}

/** Parse one x.com GraphQL `Following` response into the accounts it lists. */
function parseBrowserFollowingPage(
	_url: string,
	json: unknown,
): XFollowingPage {
	const data = json as any;
	const instructions = timelineInstructions(data);
	const users: XFollowedUser[] = [];
	const entryIds: string[] = [];
	for (const instruction of instructions ?? []) {
		for (const entry of instruction?.entries ?? []) {
			const userResults =
				entry?.content?.itemContent?.user_results ??
				entry?.item?.itemContent?.user_results;
			if (!userResults) continue;
			entryIds.push(String(entry?.entryId ?? `entry-${entryIds.length}`));
			const result = userResults.result;
			if (!result || result.__typename === "UserUnavailable") continue;
			const user = extractGraphqlUser(result);
			if (user.id && user.handle)
				users.push({ ...user, id: user.id, handle: user.handle });
		}
	}
	return {
		users,
		entryIds,
		bottomCursor: instructions ? extractBottomCursor(instructions) : undefined,
		recognized: instructions !== undefined,
		errors: graphqlErrors(data),
	};
}

/** X's Verified Organization types; other verified accounts are people. */
const X_ORGANIZATION_VERIFIED_TYPES = new Set(["Business", "Government"]);

/** X's snowflake epoch, and its launch date as the last-resort timestamp. */
const X_SNOWFLAKE_EPOCH_MS = 1288834974657n;
const X_LAUNCH_DATE = new Date("2006-03-21T00:00:00.000Z");
/** Pre-snowflake user ids were 32-bit; anything at or below is not a snowflake. */
const X_MAX_LEGACY_USER_ID = 2n ** 32n;

/**
 * A deterministic time for a followed account: its creation time, else the
 * time encoded in a snowflake user id, else X's launch date. It must never
 * depend on when the walk ran: ingestion compares `occurred_at`, so a
 * sync-time value would add a version of the row on every walk.
 */
function followedAccountTime(user: XFollowedUser): {
	at: Date;
	basis: "account_created_at" | "user_id_snowflake" | "platform_launch";
} {
	const created = user.createdAt ? new Date(user.createdAt) : null;
	if (created && !Number.isNaN(created.getTime()))
		return { at: created, basis: "account_created_at" };
	const digits =
		user.id.length > 0 && [...user.id].every((char) => char >= "0" && char <= "9");
	if (digits && BigInt(user.id) > X_MAX_LEGACY_USER_ID) {
		const ms = Number((BigInt(user.id) >> 22n) + X_SNOWFLAKE_EPOCH_MS);
		if (ms > Number(X_SNOWFLAKE_EPOCH_MS) && ms <= Date.now())
			return { at: new Date(ms), basis: "user_id_snowflake" };
	}
	return { at: X_LAUNCH_DATE, basis: "platform_launch" };
}

/**
 * One event per followed account, keyed on the connected account and the
 * followed id so a later walk updates it instead of adding another. X does
 * not say when a follow happened, so `occurred_at` is a stable account time
 * (`followedAccountTime`) and `timestamp_basis` says which one.
 */
export function followedAccountToEvent(
	user: XFollowedUser,
	follower: { id: string; handle: string },
): EventEnvelope {
	const handle = normalizeXHandle(user.handle) ?? user.handle;
	const name = user.name ?? `@${user.handle}`;
	const time = followedAccountTime(user);
	return {
		origin_id: `x_following_${follower.id}_${user.id}`,
		origin_type: "followed_account",
		payload_text: `Follows @${user.handle}${user.name ? ` (${user.name})` : ""}${
			user.description ? `: ${user.description}` : ""
		}`,
		author_name: name,
		source_url: `https://x.com/${user.handle}`,
		occurred_at: time.at,
		metadata: {
			followed_user_id: user.id,
			followed_handle: handle,
			followed_name: name,
			...(user.description ? { followed_description: user.description } : {}),
			is_blue_verified: user.isBlueVerified === true,
			...(user.verifiedType ? { verified_type: user.verifiedType } : {}),
			...(user.profileImageShape
				? { profile_image_shape: user.profileImageShape }
				: {}),
			...(user.avatarUrl ? { followed_avatar_url: user.avatarUrl } : {}),
			is_organization: X_ORGANIZATION_VERIFIED_TYPES.has(
				user.verifiedType ?? "",
			),
			followed_by_id: follower.id,
			followed_by_handle: normalizeXHandle(follower.handle) ?? follower.handle,
			followed_by_name: `@${follower.handle}`,
			timestamp_basis: time.basis,
		},
	};
}

const TWEET_FIELDS =
	"author_id,conversation_id,created_at,public_metrics,referenced_tweets";

function tweetToEvent(tweet: XTweet, originType?: string): EventEnvelope {
	const engagementData = {
		reply_count: tweet.replies,
		upvotes: tweet.likes,
		score: tweet.retweets * 2 + tweet.likes,
	};

	return {
		origin_id: tweet.id,
		payload_text: tweet.text,
		...(tweet.attachments?.length ? { attachments: tweet.attachments } : {}),
		author_name: tweet.username ? `@${tweet.username}` : undefined,
		occurred_at: tweet.publishedAt,
		origin_type: originType ?? (tweet.isReply ? "reply" : "tweet"),
		score: calculateEngagementScore("x", engagementData),
		source_url: `https://x.com/${tweet.username || "i"}/status/${tweet.id}`,
		origin_parent_id: tweet.inReplyToId || undefined,
		metadata: {
			...engagementData,
			retweet_count: tweet.retweets,
			quote_count: tweet.quotes,
			is_retweet: tweet.isRetweet,
			is_reply: tweet.isReply,
			is_quote: tweet.isQuote,
			...(tweet.authorId ? { author_id: tweet.authorId } : {}),
			...(tweet.username
				? { author_handle: normalizeXHandle(tweet.username) ?? tweet.username }
				: {}),
			...(tweet.authorDisplayName ||
			(originType === "liked_tweet" && tweet.username)
				? { author_name: tweet.authorDisplayName ?? `@${tweet.username}` }
				: {}),
			...(tweet.authorAvatarUrl
				? { author_avatar_url: tweet.authorAvatarUrl }
				: {}),
			...(tweet.conversationId
				? { conversation_id: tweet.conversationId }
				: {}),
			...(tweet.inReplyToId ? { in_reply_to_id: tweet.inReplyToId } : {}),
			...(tweet.quotedTweetId ? { quoted_tweet_id: tweet.quotedTweetId } : {}),
			...(tweet.repostedTweetId
				? { reposted_tweet_id: tweet.repostedTweetId }
				: {}),
			...(tweet.urls && tweet.urls.length > 0
				? { expanded_urls: tweet.urls }
				: {}),
			...(tweet.likedByUserId ? { liked_by_id: tweet.likedByUserId } : {}),
			...(tweet.likedByHandle
				? {
						liked_by_handle:
							normalizeXHandle(tweet.likedByHandle) ?? tweet.likedByHandle,
					}
				: {}),
			...(tweet.likedByDisplayName || tweet.likedByHandle
				? {
						liked_by_name:
							tweet.likedByDisplayName ?? `@${tweet.likedByHandle}`,
					}
				: {}),
		},
	};
}

function dmConversationIsGroup(conversationId: string): boolean {
	return !conversationId.includes("-");
}

function resolveDmCounterparty(
	conversationId: string,
	authUserId: string,
	senderId: string,
	usernameById: Map<string, string>,
	nameById: Map<string, string>,
): {
	participantId?: string;
	participantHandle?: string;
	participantName?: string;
} {
	if (dmConversationIsGroup(conversationId)) {
		return {};
	}

	const parts = conversationId.split("-").filter(Boolean);
	if (parts.length !== 2) {
		return {};
	}

	const participantId = parts.find((id) => id !== authUserId) ?? senderId;
	if (!participantId || participantId === authUserId) {
		return {};
	}

	return {
		participantId,
		participantHandle: usernameById.get(participantId),
		participantName: nameById.get(participantId),
	};
}

function buildDmMessage(
	event: XApiDmEventRecord,
	authUserId: string,
	usernameById: Map<string, string>,
	nameById: Map<string, string>,
): XDmMessage | null {
	if (event.event_type && event.event_type !== "MessageCreate") return null;
	if (!event.id || !event.text || !event.created_at || !event.sender_id) {
		return null;
	}
	if (!event.dm_conversation_id) return null;

	const senderId = event.sender_id;
	const conversationId = event.dm_conversation_id;
	const isGroup = dmConversationIsGroup(conversationId);
	const fromMe = senderId === authUserId;
	const counterparty = resolveDmCounterparty(
		conversationId,
		authUserId,
		senderId,
		usernameById,
		nameById,
	);

	return {
		id: event.id,
		text: event.text,
		senderId,
		senderHandle: usernameById.get(senderId) ?? "",
		senderName: nameById.get(senderId),
		conversationId,
		isGroup,
		fromMe,
		participantId: counterparty.participantId,
		participantHandle: counterparty.participantHandle,
		participantName: counterparty.participantName,
		publishedAt: new Date(event.created_at),
	};
}

function dmToEvent(message: XDmMessage): EventEnvelope {
	return {
		origin_id: message.id,
		payload_text: message.text,
		author_name: message.senderHandle ? `@${message.senderHandle}` : undefined,
		occurred_at: message.publishedAt,
		origin_type: "dm_message",
		origin_parent_id: message.conversationId,
		metadata: {
			sender_id: message.senderId,
			sender_handle: message.senderHandle,
			...(message.senderName ? { sender_name: message.senderName } : {}),
			from_me: message.fromMe,
			is_group: message.isGroup,
			dm_conversation_id: message.conversationId,
			...(message.participantId
				? { participant_id: message.participantId }
				: {}),
			...(message.participantHandle
				? { participant_handle: message.participantHandle }
				: {}),
			...(message.participantName
				? { participant_name: message.participantName }
				: {}),
		},
	};
}

export function finalizeDmSyncResult(
	messages: XDmMessage[],
	checkpoint: XCheckpoint,
	metadata: Record<string, unknown>,
): XSyncPage {
	const seenIds = new Set<string>();
	const deduped = messages.filter((message) => {
		if (!message.id || !message.text || seenIds.has(message.id)) return false;
		seenIds.add(message.id);
		if (
			checkpoint.last_dm_event_id &&
			message.id === checkpoint.last_dm_event_id
		) {
			return false;
		}
		return true;
	});

	const events: EventEnvelope[] = deduped.map(dmToEvent);
	events.sort(
		(a, b) =>
			new Date(b.occurred_at).getTime() - new Date(a.occurred_at).getTime(),
	);

	const newestId =
		events.length > 0 ? events[0].origin_id : checkpoint.last_dm_event_id;
	const newCheckpoint: XCheckpoint = {
		...checkpoint,
		last_dm_event_id: newestId,
	};

	return {
		events,
		checkpoint: newCheckpoint as unknown as Record<string, unknown>,
		metadata: {
			items_found: events.length,
			items_skipped: messages.length - deduped.length,
			...metadata,
		},
	};
}

export function finalizeSyncResult(
	tweets: XTweet[],
	checkpoint: XCheckpoint,
	metadata: Record<string, unknown>,
	options?: { originType?: string },
): XSyncPage {
	const seenIds = new Set<string>();
	const deduped = tweets.filter((tweet) => {
		if (!tweet.id || !tweet.text || seenIds.has(tweet.id)) return false;
		seenIds.add(tweet.id);
		if (checkpoint.last_tweet_id && tweet.id === checkpoint.last_tweet_id)
			return false;
		return true;
	});

	const events: EventEnvelope[] = deduped.map((tweet) =>
		tweetToEvent(tweet, options?.originType),
	);
	events.sort(
		(a, b) =>
			new Date(b.occurred_at).getTime() - new Date(a.occurred_at).getTime(),
	);

	const newestTweetId =
		events.length > 0 ? events[0].origin_id : checkpoint.last_tweet_id;
	const newCheckpoint: XCheckpoint = {
		last_tweet_id: newestTweetId,
		last_timestamp:
			events.length > 0 ? events[0].occurred_at : checkpoint.last_timestamp,
	};

	return {
		events,
		checkpoint: newCheckpoint as unknown as Record<string, unknown>,
		metadata: {
			items_found: events.length,
			items_skipped: tweets.length - deduped.length,
			...metadata,
		},
	};
}

export function finalizeLikedTweetsResult(
	tweets: XTweet[],
	checkpoint: XCheckpoint,
	metadata: Record<string, unknown>,
	backfill: {
		status: XLikesBackfillStatus;
		nextCursor?: string;
		pagesRead: number;
		historicalItemsRead: number;
	},
): XSyncPage {
	// A browser backfill intentionally re-observes the newest page on every run.
	// Do not drop the old boundary: deterministic origin ids let ingestion update
	// metrics/media without creating a second canonical event.
	const result = finalizeSyncResult(tweets, {}, metadata, {
		originType: "liked_tweet",
	});
	const events = result.events;
	const newest = events[0];
	const oldest = [...events].sort(
		(a, b) =>
			new Date(a.occurred_at).getTime() - new Date(b.occurred_at).getTime(),
	)[0];
	const previousOldest = checkpoint.likes_oldest_timestamp
		? new Date(checkpoint.likes_oldest_timestamp)
		: null;
	const nextOldest =
		oldest &&
		(!previousOldest ||
			new Date(oldest.occurred_at).getTime() < previousOldest.getTime())
			? oldest
			: null;
	const status =
		backfill.status === "complete" &&
		(events.length > 0 ||
			checkpoint.likes_oldest_tweet_id ||
			checkpoint.likes_backfill_completed_at)
			? "complete"
			: "in_progress";
	const completedAt =
		status === "complete"
			? (checkpoint.likes_backfill_completed_at ?? new Date())
			: undefined;

	const nextCheckpoint: XCheckpoint = {
		...checkpoint,
		last_tweet_id: newest?.origin_id ?? checkpoint.last_tweet_id,
		last_timestamp: newest?.occurred_at ?? checkpoint.last_timestamp,
		likes_backfill_status: status,
		likes_backfill_pages:
			(checkpoint.likes_backfill_pages ?? 0) + backfill.pagesRead,
		likes_oldest_tweet_id:
			nextOldest?.origin_id ?? checkpoint.likes_oldest_tweet_id,
		likes_oldest_timestamp:
			nextOldest?.occurred_at ?? checkpoint.likes_oldest_timestamp,
		...(backfill.nextCursor
			? { likes_backfill_cursor: backfill.nextCursor }
			: {}),
		...(completedAt ? { likes_backfill_completed_at: completedAt } : {}),
	};
	if (status === "complete") delete nextCheckpoint.likes_backfill_cursor;
	else delete nextCheckpoint.likes_backfill_completed_at;

	return {
		...result,
		checkpoint: nextCheckpoint as unknown as Record<string, unknown>,
		metadata: {
			...result.metadata,
			collection_status: status,
			backfill_pages_this_run: backfill.pagesRead,
			backfill_pages_total: nextCheckpoint.likes_backfill_pages,
			backfill_items_this_run: backfill.historicalItemsRead,
			backfill_next_cursor:
				status === "in_progress"
					? (nextCheckpoint.likes_backfill_cursor ?? null)
					: null,
		},
	};
}

// ── Extension dispatcher ───────────────────────────────────────
//
// Granted as ctx.browser only for the declared browser authentication mode.
// The dispatcher's dispatch() rides a host capability up to the gateway's
// /api/workers/dispatch-chrome-action bridge and out to the connection's
// selected Owletto extension. When that browser is offline, the bridge
// returns `failed` and the dispatcher throws — we surface that verbatim.

// ── Sync paths ─────────────────────────────────────────────────

interface XAuthenticatedUser {
	id: string;
	username: string;
}

function createOAuthHttpClient(accessToken: string): HttpClient {
	return createHttpClient({
		token: accessToken,
		headers: { "Content-Type": "application/json" },
		errorPrefix: "X API",
	});
}

/**
 * Resolve how many scroll/page iterations this run should perform.
 *
 * - `max_scrolls` (default 10): upper bound (also the fixed value when min is omitted).
 * - `min_scrolls` (optional): when set below max, pick uniformly in [min, max]
 *   each run so depth varies.
 */
function readScrollBudget(
	config: Record<string, unknown>,
	opts: { defaultMax?: number; cap?: number } = {},
): number {
	const defaultMax = opts.defaultMax ?? 10;
	const cap = opts.cap ?? 50;
	const max = Math.max(
		1,
		Math.min(cap, Number(config.max_scrolls ?? defaultMax) || defaultMax),
	);
	const minRaw = config.min_scrolls;
	if (minRaw === undefined || minRaw === null || minRaw === "") {
		return max;
	}
	const min = Math.max(1, Math.min(max, Number(minRaw) || 1));
	if (min >= max) return max;
	return min + Math.floor(Math.random() * (max - min + 1));
}

function readMaxPages(config: Record<string, unknown>, cap = 50): number {
	return readScrollBudget(config, { defaultMax: 10, cap });
}

function readPositiveInteger(
	value: unknown,
	fallback: number,
	cap: number,
): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(1, Math.min(cap, Math.floor(parsed)));
}

function readLikesBackfillPageBudget(config: Record<string, unknown>): number {
	return readPositiveInteger(config.backfill_pages_per_run, 20, 60);
}

function readLikesIncrementalPageBudget(
	config: Record<string, unknown>,
): number {
	return readPositiveInteger(config.incremental_pages, 2, 10);
}

/** One non-empty string from a GraphQL request URL's `variables` JSON. */
function readGraphqlVariable(
	requestUrl: string,
	name: string,
): string | undefined {
	try {
		const parsed = new URL(requestUrl);
		const raw = parsed.searchParams.get("variables");
		if (!raw) return undefined;
		const value = (JSON.parse(raw) as Record<string, unknown>)[name];
		return typeof value === "string" && value ? value : undefined;
	} catch {
		return undefined;
	}
}

export function readGraphqlCursor(requestUrl: string): string | undefined {
	return readGraphqlVariable(requestUrl, "cursor");
}

export function replaceGraphqlCursor(
	requestUrl: string,
	cursor: string,
): string {
	const parsed = new URL(requestUrl);
	if (!/(^|\.)(?:x|twitter)\.com$/i.test(parsed.hostname)) {
		throw new Error("X pagination refused a non-X request URL");
	}
	const raw = parsed.searchParams.get("variables");
	if (!raw) {
		throw new Error("X pagination response URL has no GraphQL variables");
	}
	const variables = JSON.parse(raw) as Record<string, unknown>;
	variables.cursor = cursor;
	parsed.searchParams.set("variables", JSON.stringify(variables));
	return parsed.toString();
}

/** One parsed cursor page: the item ids it carried and X's bottom cursor. */
interface XCursorPage {
	itemIds: string[];
	bottomCursor?: string;
}

/**
 * Tracks a cursor walk over one X GraphQL timeline (Likes, Following) captured
 * through the extension: which response advances the walk, the request URL to
 * replay with the next cursor, and whether the list end was reached. Late
 * duplicates of an earlier page never move the cursor back.
 */
class XCursorPageTracker {
	readonly historicalIds = new Set<string>();
	recognizedResponses = 0;
	requestedPages = 0;
	respondedPages = 0;
	pagesRead = 0;
	nextCursor: string | undefined;

	private activeRequestedCursor: string | undefined;
	private latestRequestUrl: string | undefined;
	private readonly startedFromResume: boolean;
	private terminalSeen = false;

	/**
	 * @param endsOnEmptyPage An advancing page without items ends the list even
	 * when X still returns a bottom cursor (Following does this at its end).
	 */
	constructor(
		private readonly backfill: boolean,
		resumeCursor: string | undefined,
		private readonly endsOnEmptyPage = false,
	) {
		this.nextCursor = resumeCursor;
		this.startedFromResume = resumeCursor !== undefined;
	}

	recordPage(url: string, page: XCursorPage): void {
		const isInitialPage = this.recognizedResponses === 0;
		this.recognizedResponses += 1;

		const responseCursor = readGraphqlCursor(url);
		const isRequestedPage =
			this.activeRequestedCursor !== undefined &&
			responseCursor === this.activeRequestedCursor;
		const advancesCursor =
			isRequestedPage || (isInitialPage && !this.startedFromResume);
		if (!this.latestRequestUrl || advancesCursor) this.latestRequestUrl = url;

		if (isRequestedPage) {
			this.respondedPages += 1;
			this.recordHistoricalPage(page.itemIds);
			this.activeRequestedCursor = undefined;
		}

		if (this.backfill && isInitialPage && !this.startedFromResume) {
			this.recordHistoricalPage(page.itemIds);
		}

		const empty = page.itemIds.length === 0;
		if (!advancesCursor) return;
		if (page.bottomCursor && !(this.endsOnEmptyPage && empty)) {
			this.nextCursor = page.bottomCursor;
		} else if (!empty || this.endsOnEmptyPage) {
			this.nextCursor = undefined;
			this.terminalSeen = true;
		}
	}

	prepareReplay(): string | undefined {
		const cursor = this.nextCursor;
		if (!cursor || !this.latestRequestUrl) {
			return undefined;
		}

		if (this.activeRequestedCursor === undefined) this.requestedPages += 1;
		this.activeRequestedCursor = cursor;
		this.nextCursor = cursor;
		return replaceGraphqlCursor(this.latestRequestUrl, cursor);
	}

	get unconfirmedPages(): number {
		return this.requestedPages - this.respondedPages;
	}

	status(): XLikesBackfillStatus {
		return !this.backfill || this.terminalSeen ? "complete" : "in_progress";
	}

	private recordHistoricalPage(itemIds: string[]): void {
		if (!this.backfill) return;
		this.pagesRead += 1;
		for (const id of itemIds) this.historicalIds.add(id);
	}
}

type XSyncBackend = "oauth_api" | "extension";

function requireXBrowser(
	ctx: Pick<SyncContext, "browser">,
): ChromeActionDispatcher {
	if (!ctx.browser) {
		throw new Error(
			"Use a separate X connection authenticated through your paired Chrome browser for browser-only feeds and actions.",
		);
	}
	return requireBrowser(ctx);
}

function parseGrantedScopes(scope: string | null | undefined): Set<string> {
	if (!scope) return new Set();
	return new Set(
		scope
			.split(/\s+/)
			.map((entry) => entry.trim())
			.filter(Boolean),
	);
}

function hasGrantedScopes(
	granted: Set<string>,
	required: readonly string[] | undefined,
): boolean {
	if (!required || required.length === 0) return true;
	return required.every((entry) => granted.has(entry));
}

function isTruthyConfigFlag(value: unknown): boolean {
	return value === true || value === "true" || value === 1 || value === "1";
}

function readSyncBackendPreference(
	config: Record<string, unknown>,
): XSyncBackend | null {
	if (isTruthyConfigFlag(config.use_extension)) return "extension";
	if (isTruthyConfigFlag(config.use_oauth)) return "oauth_api";
	return null;
}

/**
 * Use browser fallback only when this connection has an authorized browser grant.
 */
function resolveSyncBackend(
	ctx: SyncContext,
	config: Record<string, unknown>,
	requiredScopes: readonly string[] | undefined,
): XSyncBackend {
	const preference = readSyncBackendPreference(config);
	const accessToken = ctx.credentials?.accessToken;
	if (preference === "extension" || !accessToken) {
		requireXBrowser(ctx);
		return "extension";
	}
	if (preference === "oauth_api" || !ctx.browser) return "oauth_api";

	const granted = parseGrantedScopes(ctx.credentials?.scope);
	if (!hasGrantedScopes(granted, requiredScopes)) return "extension";

	return "oauth_api";
}

function isOAuthScopeOrAuthError(error: unknown): boolean {
	return (
		error instanceof HttpStatusError &&
		(error.status === 401 || error.status === 403)
	);
}

/** OAuth lookup failures that should defer to the paired extension on browser-first feeds. */
function isOAuthLookupFallbackError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return (
		error.message.startsWith("Could not resolve X user id for @") ||
		error.message.startsWith("Could not resolve authenticated X user") ||
		error.message === "OAuth access token missing for X connector"
	);
}

function shouldFallbackToExtension(error: unknown): boolean {
	return isOAuthScopeOrAuthError(error) || isOAuthLookupFallbackError(error);
}

async function syncWithOAuthFallback<T extends XSyncPage>(
	oauthFn: () => Promise<T>,
	extensionFn: () => Promise<T>,
): Promise<T> {
	try {
		return await oauthFn();
	} catch (error) {
		if (!shouldFallbackToExtension(error)) throw error;
		return extensionFn();
	}
}

/** Fall back only when the connection has a browser grant and OAuth is not forced. */
async function syncOAuthWithOptionalFallback<T extends XSyncPage>(
	ctx: SyncContext,
	config: Record<string, unknown>,
	oauthFn: () => Promise<T>,
	extensionFn: () => Promise<T>,
): Promise<T> {
	if (!ctx.browser || isTruthyConfigFlag(config.use_oauth)) return oauthFn();
	return syncWithOAuthFallback(oauthFn, extensionFn);
}

function extractViewerUserId(json: unknown): string | undefined {
	const data = json as Record<string, unknown>;
	const candidates = [
		(data?.data as Record<string, unknown> | undefined)?.viewer_v2,
		(data?.data as Record<string, unknown> | undefined)?.viewer,
		(data?.data as Record<string, unknown> | undefined)?.user_result,
	];
	for (const node of candidates) {
		const result = (
			node as { user_results?: { result?: { rest_id?: string } } }
		)?.user_results?.result;
		if (result?.rest_id) return String(result.rest_id);
	}
	return undefined;
}

function buildBrowserDmMessage(
	messageNode: Record<string, unknown>,
	authUserId: string,
): XDmMessage | null {
	const messageData =
		(messageNode.message_data as Record<string, unknown> | undefined) ??
		(messageNode.legacy as Record<string, unknown> | undefined);
	if (!messageData) return null;

	const id = String(
		messageNode.id ??
			messageNode.message_id ??
			messageData.id ??
			messageData.message_id ??
			"",
	);
	const text = String(messageData.text ?? messageData.full_text ?? "").trim();
	const createdAt = String(
		messageData.time ?? messageData.created_at ?? messageData.timestamp ?? "",
	);
	const senderId = String(messageData.sender_id ?? messageNode.sender_id ?? "");
	const conversationId = String(
		messageNode.conversation_id ??
			messageNode.conversationId ??
			messageData.conversation_id ??
			"",
	);
	if (!id || !text || !createdAt || !senderId || !conversationId) return null;

	const senderHandle = String(
		messageData.sender_screen_name ??
			messageData.sender_handle ??
			messageNode.sender_handle ??
			"",
	).replace(/^@+/, "");
	const senderName =
		typeof messageData.sender_name === "string"
			? messageData.sender_name
			: undefined;
	const isGroup = dmConversationIsGroup(conversationId);
	const fromMe = authUserId.length > 0 && senderId === authUserId;
	const usernameById = new Map<string, string>(
		senderHandle ? [[senderId, senderHandle]] : [],
	);
	const nameById = new Map<string, string>(
		senderName ? [[senderId, senderName]] : [],
	);
	const counterparty = resolveDmCounterparty(
		conversationId,
		authUserId,
		senderId,
		usernameById,
		nameById,
	);

	return {
		id,
		text,
		senderId,
		senderHandle,
		senderName,
		conversationId,
		isGroup,
		fromMe,
		participantId: counterparty.participantId,
		participantHandle: counterparty.participantHandle,
		participantName: counterparty.participantName,
		publishedAt: new Date(createdAt),
	};
}

function extractDmMessagesFromNode(
	node: unknown,
	authUserId: string,
	seen: Set<string>,
): XDmMessage[] {
	if (!node || typeof node !== "object") return [];

	const messages: XDmMessage[] = [];
	const record = node as Record<string, unknown>;

	if (record.message_data || record.legacy) {
		const message = buildBrowserDmMessage(record, authUserId);
		if (message && !seen.has(message.id)) {
			seen.add(message.id);
			messages.push(message);
		}
	}

	if (record.message && typeof record.message === "object") {
		messages.push(
			...extractDmMessagesFromNode(record.message, authUserId, seen),
		);
	}

	const content = record.content;
	if (content && typeof content === "object") {
		messages.push(...extractDmMessagesFromNode(content, authUserId, seen));
	}

	const entries = record.entries;
	if (Array.isArray(entries)) {
		for (const entry of entries) {
			messages.push(...extractDmMessagesFromNode(entry, authUserId, seen));
		}
	}

	const instructions = record.instructions;
	if (Array.isArray(instructions)) {
		for (const instruction of instructions) {
			messages.push(
				...extractDmMessagesFromNode(instruction, authUserId, seen),
			);
		}
	}

	const conversations = record.conversations;
	if (conversations && typeof conversations === "object") {
		for (const conversation of Object.values(conversations)) {
			messages.push(
				...extractDmMessagesFromNode(conversation, authUserId, seen),
			);
		}
	}

	const nestedCandidates = [
		record.data,
		record.timeline,
		record.inbox_initial_state,
		record.inbox_timeline,
		record.user_events,
	];
	for (const candidate of nestedCandidates) {
		messages.push(...extractDmMessagesFromNode(candidate, authUserId, seen));
	}

	return messages;
}

/** Parse x.com GraphQL DM inbox / conversation responses. */
export function parseBrowserDmResponse(
	_url: string,
	json: unknown,
	authUserId = "",
): XDmMessage[] {
	const seen = new Set<string>();
	const resolvedAuthUserId = authUserId || extractViewerUserId(json) || "";
	return extractDmMessagesFromNode(json, resolvedAuthUserId, seen);
}

async function resolveUserId(
	handle: string,
	http: HttpClient,
): Promise<string> {
	const url = new URL(
		`https://api.x.com/2/users/by/username/${encodeURIComponent(handle)}`,
	);
	const json = await http.get<{ data?: { id?: string } }>(url.toString());
	const userId = json.data?.id;
	if (!userId) {
		throw new Error(`Could not resolve X user id for @${handle}`);
	}
	return userId;
}

async function resolveAuthenticatedUser(
	http: HttpClient,
): Promise<XAuthenticatedUser> {
	const json = await http.get<{ data?: { id?: string; username?: string } }>(
		"https://api.x.com/2/users/me?user.fields=username",
	);
	const id = json.data?.id;
	const username = json.data?.username;
	if (!id || !username) {
		throw new Error("Could not resolve authenticated X user via /2/users/me");
	}
	return { id, username };
}

/** Read one source-owned page. No sync/commit path or browser fallback exists. */
async function readFollowingTimeline(
	ctx: FeedReadContext,
): Promise<FeedReadResult> {
	if (!ctx.credentials?.accessToken) {
		throw new Error("X Following source reads require OAuth credentials.");
	}
	if (ctx.query?.trim() || ctx.offset || ctx.match || ctx.window) {
		throw new Error(
			"X Following source reads support cursor pagination, not queries, offsets, matches, or window coverage.",
		);
	}
	if (
		ctx.sort &&
		!(ctx.sort.column === "occurred_at" && ctx.sort.order === "desc")
	) {
		throw new Error(
			"X Following source reads only support occurred_at descending.",
		);
	}
	const limit = ctx.limit ?? 50;
	if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
		throw new Error(
			"X Following source read limit must be an integer from 1 to 100.",
		);
	}
	const http = createOAuthHttpClient(ctx.credentials.accessToken);
	const user = await resolveAuthenticatedUser(http);
	const expected = ctx.config.expected_account_handle;
	if (
		typeof expected === "string" &&
		normalizeXHandle(expected) !== normalizeXHandle(user.username)
	) {
		throw new Error(
			`Authenticated X account @${user.username} does not match expected account ${expected}.`,
		);
	}
	const url = new URL(
		`https://api.x.com/2/users/${encodeURIComponent(user.id)}/timelines/reverse_chronological`,
	);
	url.searchParams.set("max_results", String(limit));
	url.searchParams.set("tweet.fields", `${TWEET_FIELDS},entities`);
	url.searchParams.set("expansions", "author_id");
	url.searchParams.set("user.fields", "username,name,protected");
	if (ctx.cursor) url.searchParams.set("pagination_token", ctx.cursor);
	const page = await http.get<
		Omit<XApiListResponse, "data" | "includes"> & {
			data?: Array<XApiTweetRecord & { entities?: { urls?: XExpandedUrl[] } }>;
			includes?: { users?: Array<XApiUserRecord & { protected?: boolean }> };
		}
	>(url.toString());
	if (
		page.errors?.length ||
		(!Array.isArray(page.data) && page.meta?.result_count !== 0)
	) {
		throw new Error("X Following API returned an incomplete or invalid page.");
	}
	const authors = new Map(
		(page.includes?.users ?? []).map((author) => [author.id, author]),
	);
	const handles = new Map(
		[...authors].map(([id, author]) => [id, author.username ?? ""]),
	);
	const rows: Record<string, unknown>[] = [];
	for (const record of page.data ?? []) {
		const tweet = buildApiTweet(record, handles);
		if (!tweet || !Number.isFinite(tweet.publishedAt.getTime())) {
			throw new Error(
				"X Following API returned a post without valid identity, content, or timestamp.",
			);
		}
		const author = authors.get(record.author_id ?? "");
		// A missing author/protection flag cannot establish public visibility.
		if (ctx.config.public_only === true && author?.protected !== false)
			continue;
		tweet.authorDisplayName = author?.name;
		tweet.urls = record.entities?.urls;
		const event = tweetToEvent(tweet);
		rows.push({
			...event,
			metadata: {
				...event.metadata,
				author_protected: author?.protected ?? null,
			},
		});
	}
	return {
		rows,
		nextCursor: page.meta?.next_token,
		hasMore: Boolean(page.meta?.next_token),
	};
}

async function resolveAccountHandle(
	config: Record<string, unknown>,
	http?: HttpClient,
): Promise<string> {
	const configured = normalizeHandle(
		typeof config.account_handle === "string"
			? config.account_handle
			: undefined,
	);
	if (configured) return configured;
	if (!http) {
		throw new Error(
			"account_handle is required when OAuth is unavailable for this feed",
		);
	}
	const user = await resolveAuthenticatedUser(http);
	return user.username;
}

async function paginateTweetEndpoint(
	http: HttpClient,
	buildUrl: (nextToken?: string) => URL,
	maxPages: number,
	defaultUsername?: string,
): Promise<{ tweets: XTweet[]; pageCount: number }> {
	const tweets: XTweet[] = [];
	let pageCount = 0;

	const pages = paginateByCursor<XTweet, string>(
		async (nextToken) => {
			const url = buildUrl(nextToken ?? undefined);
			const json = await http.get<XApiListResponse>(url.toString());
			pageCount += 1;
			return {
				items: parseApiListResponse(json, defaultUsername),
				nextCursor: json.meta?.next_token,
			};
		},
		{ maxPages },
	);

	for await (const items of pages) {
		tweets.push(...items);
	}

	return { tweets, pageCount };
}

async function syncViaOAuthApi(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const accessToken = ctx.credentials?.accessToken;
	if (!accessToken) {
		throw new Error("OAuth access token missing for X connector");
	}

	const http = createOAuthHttpClient(accessToken);
	const maxPages = readMaxPages(config);
	const accountHandle = normalizeHandle(
		typeof config.account_handle === "string"
			? config.account_handle
			: undefined,
	);
	const explicitSearchQuery =
		typeof config.search_query === "string" ? config.search_query.trim() : "";

	const tweets: XTweet[] = [];
	let pageCount = 0;

	if (explicitSearchQuery.length === 0 && accountHandle) {
		const userId = await resolveUserId(accountHandle, http);

		const pages = paginateByCursor<XTweet, string>(
			async (nextToken) => {
				const url = new URL(
					`https://api.x.com/2/users/${encodeURIComponent(userId)}/tweets`,
				);
				url.searchParams.set("max_results", "100");
				url.searchParams.set("tweet.fields", TWEET_FIELDS);
				if (checkpoint.last_tweet_id) {
					url.searchParams.set("since_id", checkpoint.last_tweet_id);
				}
				if (nextToken) {
					url.searchParams.set("pagination_token", nextToken);
				}

				const json = await http.get<XApiListResponse>(url.toString());
				pageCount += 1;
				return {
					items: parseApiListResponse(json, accountHandle),
					nextCursor: json.meta?.next_token,
				};
			},
			{ maxPages },
		);

		for await (const items of pages) {
			tweets.push(...items);
		}
	} else {
		const searchQuery = buildSearchQuery(config);

		const pages = paginateByCursor<XTweet, string>(
			async (nextToken) => {
				const url = new URL("https://api.x.com/2/tweets/search/recent");
				url.searchParams.set("query", searchQuery);
				url.searchParams.set("max_results", "100");
				url.searchParams.set("tweet.fields", TWEET_FIELDS);
				url.searchParams.set("expansions", "author_id");
				url.searchParams.set("user.fields", "username");
				if (checkpoint.last_tweet_id) {
					url.searchParams.set("since_id", checkpoint.last_tweet_id);
				}
				if (nextToken) {
					url.searchParams.set("next_token", nextToken);
				}

				const json = await http.get<XApiListResponse>(url.toString());
				pageCount += 1;
				return {
					items: parseApiListResponse(json),
					nextCursor: json.meta?.next_token,
				};
			},
			{ maxPages },
		);

		for await (const items of pages) {
			tweets.push(...items);
		}
	}

	return finalizeSyncResult(tweets, checkpoint, {
		backend: "oauth_api",
		api_calls: pageCount,
	});
}

/**
 * Drive the paired extension's network intercept for x.com search, parsing
 * intercepted GraphQL SearchTimeline responses.
 */
async function syncViaExtension(args: {
	ctx: SyncContext;
	url: string;
	interceptPatterns: { regex: string; flags?: string }[];
	parseResponse: (url: string, json: unknown) => XTweet[];
	maxScrolls: number;
	checkpoint: XCheckpoint;
	/** Extra metadata to fold into the result (e.g. which timeline tab). */
	metadata?: Record<string, unknown>;
	originType?: string;
}): Promise<XSyncPage> {
	const { ctx, url, interceptPatterns, parseResponse, maxScrolls, checkpoint } =
		args;
	const result = await extensionNetworkSync<XTweet>({
		dispatcher: requireXBrowser(ctx),
		config: {
			interceptPatterns,
			allowedOrigins: X_ALLOWED_ORIGINS,
			maxScrolls,
			scrollDelayMs: 2000,
			responseTimeoutMs: 5000,
		},
		url,
		parseResponse,
		checkAuth: assertXPageOpen,
	});

	return finalizeSyncResult(
		result.items,
		checkpoint,
		{
			backend: result.backend,
			api_calls: result.apiCallCount,
			...(args.metadata ?? {}),
		},
		args.originType ? { originType: args.originType } : undefined,
	);
}

async function syncSearchViaExtension(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const searchQuery = buildSearchQuery(config);
	const maxScrolls = readMaxPages(config);
	const searchFilter = (config.search_filter as string) ?? "live";
	const searchUrl = `https://x.com/search?q=${encodeURIComponent(searchQuery)}&src=typed_query&f=${searchFilter}`;

	return syncViaExtension({
		ctx,
		url: searchUrl,
		interceptPatterns: [xGraphqlInterceptPattern("Search")],
		parseResponse: parseBrowserSearchResponse,
		maxScrolls,
		checkpoint,
		metadata: { search_query: searchQuery, search_filter: searchFilter },
	});
}

async function syncMyTweetsViaOAuthApi(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const accessToken = ctx.credentials?.accessToken;
	if (!accessToken) {
		throw new Error("OAuth access token missing for my_tweets feed");
	}

	const http = createOAuthHttpClient(accessToken);
	const maxPages = readMaxPages(config);
	const authUser = await resolveAuthenticatedUser(http);
	const accountHandle = await resolveAccountHandle(config, http);
	const userId =
		accountHandle === authUser.username
			? authUser.id
			: await resolveUserId(accountHandle, http);

	const { tweets, pageCount } = await paginateTweetEndpoint(
		http,
		(nextToken) => {
			const url = new URL(
				`https://api.x.com/2/users/${encodeURIComponent(userId)}/tweets`,
			);
			url.searchParams.set("max_results", "100");
			url.searchParams.set("tweet.fields", TWEET_FIELDS);
			if (checkpoint.last_tweet_id) {
				url.searchParams.set("since_id", checkpoint.last_tweet_id);
			}
			if (nextToken) {
				url.searchParams.set("pagination_token", nextToken);
			}
			return url;
		},
		maxPages,
		accountHandle,
	);

	return finalizeSyncResult(tweets, checkpoint, {
		backend: "oauth_api",
		api_calls: pageCount,
		account_handle: accountHandle,
		feed: "my_tweets",
	});
}

async function syncMyTweetsViaExtension(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const accountHandle = await resolveAccountHandle(config);
	const maxScrolls = readMaxPages(config);
	const profileUrl = `https://x.com/${encodeURIComponent(accountHandle)}`;

	return syncViaExtension({
		ctx,
		url: profileUrl,
		// The profile's Posts tab loads through UserOriginalsTimeline; older
		// x.com builds used UserTweets.
		interceptPatterns: [
			xGraphqlInterceptPattern("UserOriginals"),
			xGraphqlInterceptPattern("UserTweets"),
		],
		parseResponse: parseBrowserTimelineResponse,
		maxScrolls,
		checkpoint,
		metadata: { account_handle: accountHandle, feed: "my_tweets" },
	});
}

/**
 * Pagination for a captured X timeline: replay the page's own GraphQL request
 * in the page with the tracker's next cursor. Failures are recorded, never
 * thrown, so pages already captured are kept.
 */
function cursorReplayTrigger(
	pages: XCursorPageTracker,
	label: string,
	parserErrors: string[],
) {
	return async (
		_tabId: number,
		browserDispatcher: ChromeActionDispatcher,
		sessionId: string,
	): Promise<void> => {
		let requestUrl: string | undefined;
		try {
			requestUrl = pages.prepareReplay();
		} catch {
			parserErrors.push(`X ${label} cursor rewrite failed`);
			return;
		}
		if (!requestUrl) return;
		let observation: { ok?: boolean; status?: number };
		try {
			observation = await browserDispatcher.dispatch<{
				ok?: boolean;
				status?: number;
			}>("network_intercept_replay", {
				session_id: sessionId,
				url: requestUrl,
				allowed_origins: X_ALLOWED_ORIGINS,
			});
		} catch {
			parserErrors.push(`X ${label} cursor request failed (transport_error)`);
			return;
		}
		if (observation.ok !== true) {
			parserErrors.push(
				`X ${label} cursor request failed (${observation.status ?? "unknown"})`,
			);
		}
	};
}

async function syncLikedTweetsViaExtension(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const accountHandle = await resolveAccountHandle(config);
	const likesUrl = `https://x.com/${encodeURIComponent(accountHandle)}/likes`;
	const dispatcher = requireXBrowser(ctx);
	const previouslyComplete = checkpoint.likes_backfill_status === "complete";
	const pageBudget = previouslyComplete
		? readLikesIncrementalPageBudget(config)
		: readLikesBackfillPageBudget(config);
	const startsAtFirstPage =
		!previouslyComplete && !checkpoint.likes_backfill_cursor;
	const pages = new XCursorPageTracker(
		!previouslyComplete,
		previouslyComplete ? undefined : checkpoint.likes_backfill_cursor,
	);
	let owner: XTimelinePage["owner"];
	const parserErrors: string[] = [];
	const responseShapes = new Set<string>();
	let parsedJsonResponses = 0;

	const parseResponse = (url: string, json: unknown): XTweet[] => {
		parsedJsonResponses += 1;
		if (responseShapes.size < X_RESPONSE_SHAPE_MAX_SAMPLES) {
			responseShapes.add(summarizeXResponseShape(json));
		}
		const page = parseBrowserTimelinePage(url, json);
		parserErrors.push(...page.errors);
		if (!page.recognized || page.errors.length > 0) {
			return [];
		}
		pages.recordPage(url, {
			itemIds: page.tweets.map((tweet) => tweet.id),
			bottomCursor: page.bottomCursor,
		});
		owner = page.owner ?? owner;

		return page.tweets.map((tweet) => ({
			...tweet,
			likedByUserId: owner?.id,
			likedByHandle: owner?.handle ?? accountHandle,
			likedByDisplayName:
				owner?.displayName ?? `@${owner?.handle ?? accountHandle}`,
		}));
	};

	const paginationRequests = Math.max(
		0,
		pageBudget - (startsAtFirstPage || previouslyComplete ? 1 : 0),
	);
	const result = await extensionNetworkSync<XTweet>({
		dispatcher,
		config: {
			interceptPatterns: [{ regex: X_LIKES_INTERCEPT_PATTERN }],
			allowedOrigins: X_ALLOWED_ORIGINS,
			maxScrolls: paginationRequests,
			scrollDelayMs: 750,
			responseTimeoutMs: 5000,
		},
		url: likesUrl,
		parseResponse,
		checkAuth: assertXPageOpen,
		triggerNextPage: cursorReplayTrigger(pages, "likes", parserErrors),
	});

	if (pages.recognizedResponses === 0) {
		if (result.apiCallCount === 0) {
			throw new Error(
				`X likes captured no matching GraphQL responses (pattern=${X_LIKES_INTERCEPT_PATTERN})`,
			);
		}
		if (parsedJsonResponses === 0) {
			throw new Error(
				`X likes captured ${result.apiCallCount} matching response(s), but none contained parseable JSON`,
			);
		}
		throw new Error(
			`X likes captured ${result.apiCallCount} matching response(s) and parsed ${parsedJsonResponses} JSON response(s), but found no recognizable timeline shape (keys=${Array.from(responseShapes).join("|")})${
				parserErrors.length > 0 ? `: ${parserErrors.join("; ")}` : ""
			}`,
		);
	}
	const status = pages.status();
	return finalizeLikedTweetsResult(
		result.items,
		checkpoint,
		{
			backend: result.backend,
			api_calls: result.apiCallCount,
			account_handle: accountHandle,
			feed: "liked_tweets",
			collection_scope: "x_browser_visible_history",
			pages_requested: pages.requestedPages,
			pages_received: pages.respondedPages,
			pages_unconfirmed: pages.unconfirmedPages,
			parser_errors: parserErrors,
		},
		{
			status,
			nextCursor: status === "in_progress" ? pages.nextCursor : undefined,
			pagesRead: pages.pagesRead,
			historicalItemsRead: pages.historicalIds.size,
		},
	);
}

/**
 * Walk the connected account's Following list from the paired browser. Each
 * run reads the top page (new follows appear first), then continues from the
 * checkpointed cursor for up to `pages_per_run` pages. When the list ends the
 * cursor is cleared, so the next run walks again from the top.
 */
async function syncFollowingViaExtension(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const accountId = requireXAccount(ctx);
	const dispatcher = requireXBrowser(ctx);
	const accountHandle = await resolveAccountHandle(config);
	const followingUrl = `https://x.com/${encodeURIComponent(accountHandle)}/following`;
	const pageBudget = readPositiveInteger(config.pages_per_run, 5, 30);
	const resumeCursor = checkpoint.following_cursor;
	const pages = new XCursorPageTracker(true, resumeCursor, true);
	const parserErrors: string[] = [];
	const listOwners = new Set<string>();

	const parseResponse = (url: string, json: unknown): XFollowedUser[] => {
		const page = parseBrowserFollowingPage(url, json);
		parserErrors.push(...page.errors);
		if (!page.recognized || page.errors.length > 0) return [];
		// The request names whose list this is. Only the connected account's own
		// list may be attributed to it.
		const owner = readGraphqlVariable(url, "userId") ?? "unknown";
		if (owner !== accountId) {
			listOwners.add(owner);
			return [];
		}
		pages.recordPage(url, {
			itemIds: page.entryIds,
			bottomCursor: page.bottomCursor,
		});
		return page.users;
	};

	const result = await extensionNetworkSync<XFollowedUser>({
		dispatcher,
		config: {
			interceptPatterns: [{ regex: X_FOLLOWING_INTERCEPT_PATTERN }],
			allowedOrigins: X_ALLOWED_ORIGINS,
			// The page loads the top page itself; a resumed walk spends the whole
			// budget past it.
			maxScrolls: Math.max(0, pageBudget - (resumeCursor ? 0 : 1)),
			scrollDelayMs: 750,
			responseTimeoutMs: 5000,
		},
		url: followingUrl,
		parseResponse,
		checkAuth: assertXPageOpen,
		triggerNextPage: cursorReplayTrigger(pages, "following", parserErrors),
	});

	if (listOwners.size > 0) {
		throw new Error(
			`X Following list for account_handle "${accountHandle}" is not the connected account's list; set account_handle to the connected account's own handle`,
		);
	}
	if (pages.recognizedResponses === 0) {
		throw new Error(
			`X Following captured ${result.apiCallCount} matching response(s) but no recognizable list (pattern=${X_FOLLOWING_INTERCEPT_PATTERN})${
				parserErrors.length > 0 ? `: ${parserErrors.join("; ")}` : ""
			}`,
		);
	}

	const observedAt = new Date();
	const follower = { id: accountId, handle: accountHandle };
	const seen = new Set<string>();
	const events = result.items.flatMap((user) => {
		if (seen.has(user.id)) return [];
		seen.add(user.id);
		return [followedAccountToEvent(user, follower)];
	});
	const status = pages.status();
	const nextCheckpoint: XCheckpoint = { ...checkpoint };
	if (status === "complete") {
		delete nextCheckpoint.following_cursor;
		nextCheckpoint.following_walk_completed_at = observedAt;
	} else if (pages.nextCursor) {
		nextCheckpoint.following_cursor = pages.nextCursor;
	}
	return {
		events,
		checkpoint: nextCheckpoint as unknown as Record<string, unknown>,
		metadata: {
			items_found: events.length,
			backend: result.backend,
			api_calls: result.apiCallCount,
			account_handle: accountHandle,
			feed: "following",
			collection_status: status,
			pages_requested: pages.requestedPages,
			pages_received: pages.respondedPages,
			pages_unconfirmed: pages.unconfirmedPages,
			parser_errors: parserErrors,
			next_cursor: nextCheckpoint.following_cursor ?? null,
		},
	};
}

async function syncLikedTweetsViaOAuthApi(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const accessToken = ctx.credentials?.accessToken;
	if (!accessToken) {
		throw new Error("OAuth access token missing for liked_tweets feed");
	}

	const http = createOAuthHttpClient(accessToken);
	const maxPages = readMaxPages(config);
	const authUser = await resolveAuthenticatedUser(http);
	const accountHandle = await resolveAccountHandle(config, http);
	const userId =
		accountHandle === authUser.username
			? authUser.id
			: await resolveUserId(accountHandle, http);

	const { tweets, pageCount } = await paginateTweetEndpoint(
		http,
		(nextToken) => {
			const url = new URL(
				`https://api.x.com/2/users/${encodeURIComponent(userId)}/liked_tweets`,
			);
			url.searchParams.set("max_results", "100");
			url.searchParams.set("tweet.fields", TWEET_FIELDS);
			url.searchParams.set("expansions", "author_id");
			url.searchParams.set("user.fields", "username");
			if (nextToken) {
				url.searchParams.set("pagination_token", nextToken);
			}
			return url;
		},
		maxPages,
	);

	// Stamp the liker on every row: the `liker` attribution reads
	// `metadata.liked_by_*`, so without this the OAuth backend would resolve
	// only the author and silently drop half the feed's declared people graph.
	const likedBy = tweets.map((tweet) => ({
		...tweet,
		likedByUserId: userId,
		likedByHandle: accountHandle,
		likedByDisplayName: `@${accountHandle}`,
	}));

	const result = finalizeSyncResult(
		likedBy,
		checkpoint,
		{
			backend: "oauth_api",
			api_calls: pageCount,
			account_handle: accountHandle,
			feed: "liked_tweets",
		},
		{ originType: "liked_tweet" },
	);

	// finalizeSyncResult only knows the shared tweet watermark. Carry the
	// extension backfill state forward untouched: a connection that switches
	// backends must not lose its resumable cursor and restart the whole backfill.
	return {
		...result,
		checkpoint: {
			...checkpoint,
			...result.checkpoint,
		} as unknown as Record<string, unknown>,
	};
}

async function syncBookmarksViaOAuthApi(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const accessToken = ctx.credentials?.accessToken;
	if (!accessToken) {
		throw new Error("OAuth access token missing for bookmarks feed");
	}

	const http = createOAuthHttpClient(accessToken);
	const maxPages = readMaxPages(config);
	const authUser = await resolveAuthenticatedUser(http);

	const { tweets, pageCount } = await paginateTweetEndpoint(
		http,
		(nextToken) => {
			const url = new URL(
				`https://api.x.com/2/users/${encodeURIComponent(authUser.id)}/bookmarks`,
			);
			url.searchParams.set("max_results", "100");
			url.searchParams.set("tweet.fields", TWEET_FIELDS);
			url.searchParams.set("expansions", "author_id");
			url.searchParams.set("user.fields", "username");
			if (nextToken) {
				url.searchParams.set("pagination_token", nextToken);
			}
			return url;
		},
		maxPages,
	);

	return finalizeSyncResult(
		tweets,
		checkpoint,
		{
			backend: "oauth_api",
			api_calls: pageCount,
			feed: "bookmarks",
		},
		{ originType: "bookmark" },
	);
}

async function syncBookmarksViaExtension(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const maxScrolls = readMaxPages(config);

	return syncViaExtension({
		ctx,
		url: "https://x.com/i/bookmarks",
		interceptPatterns: [xGraphqlInterceptPattern("Bookmark")],
		parseResponse: parseBrowserTimelineResponse,
		maxScrolls,
		checkpoint,
		metadata: { feed: "bookmarks" },
		originType: "bookmark",
	});
}

function parseApiDmListResponse(
	json: XApiDmListResponse,
	authUserId: string,
): XDmMessage[] {
	const users = json.includes?.users ?? [];
	const usernameById = new Map(
		users.map((user) => [user.id, user.username ?? ""]),
	);
	const nameById = new Map(users.map((user) => [user.id, user.name ?? ""]));

	return (json.data ?? [])
		.map((event) => buildDmMessage(event, authUserId, usernameById, nameById))
		.filter((message): message is XDmMessage => message !== null);
}

async function syncDirectMessagesViaOAuthApi(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const accessToken = ctx.credentials?.accessToken;
	if (!accessToken) {
		throw new Error(
			"OAuth access token missing for direct_messages feed (requires dm.read)",
		);
	}

	const http = createOAuthHttpClient(accessToken);
	const maxPages = readMaxPages(config);
	const authUser = await resolveAuthenticatedUser(http);
	const messages: XDmMessage[] = [];
	let pageCount = 0;

	const pages = paginateByCursor<XDmMessage, string>(
		async (nextToken) => {
			const url = new URL("https://api.x.com/2/dm_events");
			url.searchParams.set("max_results", "100");
			url.searchParams.set(
				"dm_event.fields",
				"id,text,created_at,sender_id,dm_conversation_id,event_type",
			);
			url.searchParams.set("event_types", "MessageCreate");
			url.searchParams.set("expansions", "sender_id,participant_ids");
			url.searchParams.set("user.fields", "username,name");
			if (nextToken) {
				url.searchParams.set("pagination_token", nextToken);
			}

			const json = await http.get<XApiDmListResponse>(url.toString());
			pageCount += 1;
			return {
				items: parseApiDmListResponse(json, authUser.id),
				nextCursor: json.meta?.next_token,
			};
		},
		{ maxPages },
	);

	for await (const items of pages) {
		messages.push(...items);
	}

	return finalizeDmSyncResult(messages, checkpoint, {
		backend: "oauth_api",
		api_calls: pageCount,
		feed: "direct_messages",
	});
}

async function syncDirectMessagesViaExtension(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const maxScrolls = readMaxPages(config);
	let authUserId =
		typeof config.account_user_id === "string"
			? config.account_user_id.trim()
			: "";

	const result = await extensionNetworkSync<XDmMessage>({
		dispatcher: requireXBrowser(ctx),
		config: {
			interceptPatterns: [
				xGraphqlInterceptPattern("DM"),
				xGraphqlInterceptPattern("Dm"),
				xGraphqlInterceptPattern("Message"),
				xGraphqlInterceptPattern("Inbox"),
			],
			allowedOrigins: X_ALLOWED_ORIGINS,
			maxScrolls,
			scrollDelayMs: 2000,
			responseTimeoutMs: 5000,
		},
		url: "https://x.com/messages",
		parseResponse: (_url, json) => {
			if (!authUserId) {
				authUserId = extractViewerUserId(json) ?? authUserId;
			}
			return parseBrowserDmResponse(_url, json, authUserId);
		},
		checkAuth: assertXPageOpen,
	});

	return finalizeDmSyncResult(result.items, checkpoint, {
		backend: result.backend,
		api_calls: result.apiCallCount,
		feed: "direct_messages",
	});
}

/**
 * Personalized home timeline via the extension's content-script scrape.
 * Network capture can't read it (the CDP debugger stops the feed rendering).
 */
async function syncHomeFeedViaDomScrape(
	ctx: SyncContext,
	config: Record<string, unknown>,
	checkpoint: XCheckpoint,
): Promise<XSyncPage> {
	const maxScrolls = readScrollBudget(config, { defaultMax: 10, cap: 30 });
	const {
		items: rows,
		loggedIn,
		landedUrl,
	} = await extensionDomScrape<HomeFeedRow>({
		dispatcher: requireXBrowser(ctx),
		url: "https://x.com/home",
		config: {
			...HOME_FEED_SCRAPE_CONFIG,
			scroll: { ...HOME_FEED_SCRAPE_CONFIG.scroll, max: maxScrolls },
		},
		parseRows: (raw) => raw as HomeFeedRow[],
		allowedOrigins: X_ALLOWED_ORIGINS,
	});

	assertXPageOpen(landedUrl);
	if (!loggedIn) {
		throw Object.assign(
			new Error(
				"Not logged into X. Sign in to x.com in the paired Chrome profile, then re-run the sync.",
			),
			{ code: "AUTH_MISSING" as const },
		);
	}

	const tweets = buildHomeFeedTweets(rows);
	const page = finalizeSyncResult(tweets, checkpoint, {
		backend: "extension-cs-scrape",
		items_scraped: rows.length,
		scrolls_this_run: maxScrolls,
		timeline: "home",
	});
	// Stamp the connection's author setting for the home-feed author gate.
	const createAuthors = config.create_authors === true;
	return {
		...page,
		events: page.events.map((event) => ({
			...event,
			metadata: { ...event.metadata, create_authors: createAuthors },
		})),
	};
}

// ── Config schemas ─────────────────────────────────────────────

const backendPreferenceProperties = {
	use_extension: {
		type: "boolean",
		default: false,
		description:
			"Use the paired Chrome browser. Requires a separate X connection authenticated with the browser method.",
	},
	use_oauth: {
		type: "boolean",
		default: false,
		description:
			"Force the X API even when scopes are missing (will fail unless re-authorized).",
	},
} as const;

const scrollBudgetProperties = {
	max_scrolls: {
		type: "integer",
		minimum: 1,
		maximum: 50,
		default: 10,
		description:
			"Maximum scroll/page iterations this feed may perform (default: 10). With min_scrolls, this is the upper end of a per-run random range.",
	},
	min_scrolls: {
		type: "integer",
		minimum: 1,
		maximum: 50,
		description:
			"Optional lower bound. When set below max_scrolls, each sync picks a uniform random scroll count in [min_scrolls, max_scrolls].",
	},
} as const;

const searchConfigSchema = {
	type: "object",
	anyOf: [{ required: ["search_query"] }, { required: ["account_handle"] }],
	properties: {
		search_query: {
			type: "string",
			minLength: 1,
			description:
				'Search query for tweets (e.g., "nodejs", "#programming", "from:user")',
		},
		account_handle: {
			type: "string",
			minLength: 1,
			description:
				'Optional X handle to track directly (e.g. "openai" or "@openai"). Used when search_query is omitted.',
		},
		search_filter: {
			type: "string",
			enum: ["live", "top"],
			default: "live",
			description:
				'Search tab: "live" for Latest (chronological), "top" for Top (popular/algorithmic)',
		},
		...scrollBudgetProperties,
		...backendPreferenceProperties,
	},
};

const homeFeedConfigSchema = {
	type: "object",
	properties: {
		max_scrolls: {
			type: "integer",
			minimum: 1,
			maximum: 30,
			default: 10,
			description:
				"Maximum scroll iterations for the home timeline (default: 10). Upper end of the range when min_scrolls is set.",
		},
		min_scrolls: {
			type: "integer",
			minimum: 1,
			maximum: 30,
			description:
				"Optional lower bound. When set below max_scrolls, each sync picks a uniform random scroll count in [min_scrolls, max_scrolls].",
		},
		create_authors: {
			type: "boolean",
			default: false,
			description:
				"Create a new person for each author seen on the home timeline (default: false). When off, timeline posts only link to people that already exist.",
		},
	},
};

const accountTimelineConfigSchema = {
	type: "object",
	properties: {
		account_handle: {
			type: "string",
			minLength: 1,
			description:
				'Optional X handle (e.g. "example_account"). Defaults to the authenticated account when OAuth is available.',
		},
		...scrollBudgetProperties,
		...backendPreferenceProperties,
	},
};

const likedTweetsConfigSchema = {
	type: "object",
	properties: {
		account_handle: {
			type: "string",
			minLength: 1,
			description:
				'Optional X handle (e.g. "testuser"). Defaults to the authenticated account on OAuth; required for extension collection.',
		},
		...backendPreferenceProperties,
		backfill_pages_per_run: {
			type: "integer",
			minimum: 1,
			maximum: 60,
			default: 20,
			description:
				"Maximum cursor pages consumed by one historical browser backfill run. The next cursor is checkpointed so later runs resume exactly.",
		},
		incremental_pages: {
			type: "integer",
			minimum: 1,
			maximum: 10,
			default: 2,
			description:
				"Pages read from the newest likes after the historical backfill reaches the platform boundary.",
		},
	},
};

const followingConfigSchema = {
	type: "object",
	required: ["account_handle"],
	properties: {
		account_handle: {
			type: "string",
			minLength: 1,
			description:
				'The connected account\'s own X handle (e.g. "testuser"). Its Following list is read in the paired browser.',
		},
		pages_per_run: {
			type: "integer",
			minimum: 1,
			maximum: 30,
			default: 5,
			description:
				"Maximum Following pages read per run. The walk position is checkpointed so the next run continues; after the end of the list the next run starts again from the top.",
		},
	},
};

const bookmarksConfigSchema = {
	type: "object",
	properties: {
		account_handle: {
			type: "string",
			minLength: 1,
			description:
				'Optional X handle (e.g. "example_account") for DM counterparty resolution when the viewer id is unavailable.',
		},
		account_user_id: {
			type: "string",
			minLength: 1,
			description:
				"Optional numeric X user id for DM from_me / counterparty resolution on the extension path.",
		},
		...scrollBudgetProperties,
		...backendPreferenceProperties,
	},
};

const engagementMetadataSchema = {
	type: "object",
	properties: {
		reply_count: { type: "number" },
		upvotes: { type: "number", description: "Likes" },
		score: { type: "number" },
		retweet_count: { type: "number" },
		quote_count: { type: "number" },
		is_retweet: { type: "boolean" },
		is_reply: { type: "boolean" },
		is_quote: { type: "boolean" },
		conversation_id: { type: "string" },
		in_reply_to_id: { type: "string" },
		quoted_tweet_id: { type: "string" },
		reposted_tweet_id: { type: "string" },
		expanded_urls: { type: "array", items: { type: "object" } },
		author_id: { type: "string", description: "X numeric user id" },
		author_handle: { type: "string", description: "X @handle without @" },
		author_name: { type: "string", description: "Display name" },
		author_avatar_url: {
			type: "string",
			description: "Author profile photo URL",
		},
		liked_by_id: { type: "string", description: "Connected X numeric user id" },
		liked_by_handle: {
			type: "string",
			description: "Connected X @handle without @",
		},
		liked_by_name: { type: "string", description: "Connected account name" },
	},
};

const dmMetadataSchema = {
	type: "object",
	properties: {
		sender_id: { type: "string" },
		sender_handle: { type: "string" },
		sender_name: { type: "string" },
		participant_id: { type: "string" },
		participant_handle: { type: "string" },
		participant_name: { type: "string" },
		from_me: { type: "boolean" },
		is_group: { type: "boolean" },
		dm_conversation_id: { type: "string" },
	},
};

// ── prepare_reply handoff (browser stage, human submits) ───────
//
// Runs on the shared page-activated draft runner (`page-activated-draft.ts`), like
// `linkedin.prepare_comment`. There is deliberately no URL-based path:
// X ignores the `?text=` prefill parameter on /intent/post, /intent/tweet and
// /compose/post alike, with and without `in_reply_to` (verified 2026-08-02
// against the signed-in app). The only way to put text in X's composer is to
// type it, so this drives the paired Owletto Chrome and stops before submit.

/** Cap the explanation shown in the in-page banner. Mirrors linkedin. */
export const truncateHandoffReason = truncateSharedHandoffReason;

const X_HANDOFF_TITLE = "Lobu staged this reply";
const X_HANDOFF_INSTRUCTION =
	"Review the draft and click Reply yourself — Lobu did not submit.";
const X_HANDOFF_COMPOSER_SELECTORS = [
	'[data-testid="tweetTextarea_0"]',
	'div[role="textbox"][contenteditable="true"]',
];
const X_HANDOFF_HOST_SELECTORS = ["form"];

/**
 * JS expression: inject a small Lobu handoff banner above X's reply composer,
 * carrying the reason this post was worth answering.
 *
 * Without it the staged page is context-free — you get a draft in a box with no
 * record of why the agent thought this post mattered, which is most of what you
 * need in order to accept, edit, or bin it. Same banner as
 * `linkedin.prepare_comment`, adapted for X: its own composer selectors, no
 * side-panel footer line.
 *
 * Best-effort: X re-renders aggressively and may drop the node. Never fatal —
 * the draft is already staged by the time this runs.
 */
export function buildInjectHandoffBannerExpression(opts: {
	reason?: string;
}): string {
	return buildSharedHandoffBannerExpression({
		reason: opts.reason,
		title: X_HANDOFF_TITLE,
		instruction: X_HANDOFF_INSTRUCTION,
		composerSelectors: X_HANDOFF_COMPOSER_SELECTORS,
		hostSelectors: X_HANDOFF_HOST_SELECTORS,
	});
}

export interface PrepareReplyResult {
	prepared: boolean;
	tab_id?: number;
	tweet_url: string;
	body: string;
	method: "type_ref";
	staged_text?: string;
	submitted: false;
	/** X's own Reply button was disabled — it will not accept the draft as written. */
	submit_blocked: boolean;
	/** Whether the in-page handoff banner was injected. */
	banner_shown?: boolean;
	/** Truncated reason shown on the banner (if any). */
	reason_preview?: string;
	message: string;
}

/**
 * Normalize a tweet reference into an x.com status permalink. Accepts a full
 * x.com/twitter.com status URL, a bare numeric tweet id, or the `i/web/status`
 * form. Returns null when nothing addressable can be derived — callers must
 * treat that as an error rather than navigating somewhere arbitrary.
 */
export function normalizeXPostUrl(raw: string): string | null {
	const value = raw.trim();
	if (!value) return null;

	if (/^\d{6,}$/.test(value)) {
		return `https://x.com/i/web/status/${value}`;
	}

	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return null;
	}
	const host = parsed.hostname.replace(/^www\./, "");
	if (host !== "x.com" && host !== "twitter.com") return null;

	const statusId = parsed.pathname.match(/\/status(?:es)?\/(\d{6,})/);
	if (!statusId) return null;
	// Preserve the handle when present — x.com/i/web/status/<id> redirects, and
	// the canonical form is friendlier in the handoff banner and logs.
	const handle = parsed.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status/);
	return handle
		? `https://x.com/${handle[1]}/status/${statusId[1]}`
		: `https://x.com/i/web/status/${statusId[1]}`;
}

/**
 * Throws when X showed one of its walls instead of the requested page: its
 * account check, or a sign-in page. Returns true so it also serves as
 * extensionNetworkSync's checkAuth, whose own failure reads as a sign-out.
 *
 * Matched on the path with a segment boundary, not as a substring: an X handle
 * may start with "login" (e.g. @LoginRadius), and a bare `includes("/login")`
 * reads https://x.com/loginradius/status/123 as an auth wall and kills the run
 * on a perfectly signed-in page.
 */
export function assertXPageOpen(url: string | undefined): true {
	if (!url) return true;
	let path: string;
	try {
		path = new URL(url).pathname.toLowerCase();
	} catch {
		return true;
	}
	const wall = X_AUTH_WALL_PATHS.find(
		(wall) => path === wall || path.startsWith(`${wall}/`),
	);
	if (wall === X_ACCOUNT_CHECK_PATH) throw new Error(X_ACCOUNT_CHECK_MESSAGE);
	if (wall) {
		throw Object.assign(
			new Error(
				`Not logged into X (landed on ${url}). Sign in to x.com in the paired Chrome profile, then retry.`,
			),
			{ code: "AUTH_MISSING" as const },
		);
	}
	return true;
}

interface XA11yNode {
	ref_id: number;
	role?: string;
	name?: string;
	/** Something covers the element's centre (extension 0.9.24+); a user could not reach it. */
	obscured?: boolean;
	disabled?: boolean;
}

/** The accessible name X gives its composer text box. */
const X_COMPOSER_NAME = "post text";

/**
 * Page code shared by both composer reads. `box` is X's composer text box when
 * the tab holds exactly one, else null: with two (the compose dialog open over
 * a reply box) no read can say which one a ref will type into. `composer` is
 * the box's ancestor holding the toolbar; X keeps attached photos, videos and
 * GIFs and the Reply button there, beside the box rather than in it.
 */
const X_REPLY_COMPOSER_JS = `
  const boxes = document.querySelectorAll('[data-testid="tweetTextarea_0"]');
  const box = boxes.length === 1 ? boxes[0] : null;
  let composer = box;
  while (composer && !composer.querySelector('[data-testid="toolBar"]'))
    composer = composer.parentElement;`;

/**
 * The reply composer before anything is typed: how many composers the tab
 * holds, and whether the reply one already holds a draft (the shared draft
 * rule, text or embedded content, plus attachments beside the box). With no
 * toolbar ancestor the attachments cannot be read, so `holds_draft` is null and
 * the action refuses. Never the draft's text: browser action results are kept
 * with the run, and a draft the user left in X is theirs.
 */
function buildReadComposerStateExpression(): string {
	return `(async () => {${X_REPLY_COMPOSER_JS}
  return {
    composers: boxes.length,
    holds_draft: composer
      ? ${draftPageKitExpression("prepare_reply")}.holdsDraft(box) ||
        Boolean(composer.querySelector('[data-testid="attachments"]'))
      : null,
  };
})()`;
}

/**
 * Read back what landed in the composer after typing, so the caller can fail
 * loudly instead of reporting a staged draft that is not there.
 *
 * `submit_enabled` is X's own verdict on the draft. We never click the button —
 * we read its `aria-disabled` because X disables it when the draft breaks a rule
 * it enforces and we deliberately do not model, above all its weighted character
 * count (URLs = 23 each, CJK/emoji = 2). With non-empty text in the box, a
 * disabled button means X will not accept this draft as written.
 */
function buildReadStagedReplyExpression(): string {
	return `(async () => {${X_REPLY_COMPOSER_JS}
  const btn = composer?.querySelector(
    '[data-testid="tweetButtonInline"], [data-testid="tweetButton"]',
  );
  return {
    composers: boxes.length,
    staged_text: box ? box.innerText.replace(/\\n+$/, "") : null,
    submit_enabled: btn ? btn.getAttribute("aria-disabled") !== "true" : null,
  };
})()`;
}

async function readXReplyComposer<T>(
	dispatcher: ChromeActionDispatcher,
	tabId: number,
	expression: string,
): Promise<Partial<T>> {
	const read = await dispatcher.dispatch<{ value?: Partial<T> }>("evaluate", {
		tab_id: tabId,
		expression,
		await_promise: true,
		allowed_origins: X_ALLOWED_ORIGINS,
	});
	return read.value ?? {};
}

/**
 * Stage a reply draft on an X post in the paired Chrome: navigate → focus the
 * reply composer → type the draft. Then stop.
 *
 * HARD RULE — never auto-post:
 *  - never click Reply / Post / Send
 *  - never press Enter / Cmd+Enter after typing
 *  - only focus the composer and type
 * The human must click Reply themselves.
 */
export async function prepareXReply(
	dispatcher: ChromeActionDispatcher,
	opts: {
		tweetUrl: string;
		body: string;
		/** Short explanation for the in-page banner — why this post is worth a reply. */
		reason?: string;
		/** Inject the in-page handoff banner (default true). */
		banner?: boolean;
	},
): Promise<PrepareReplyResult> {
	const body = opts.body.trim();
	if (!body) {
		throw new Error("prepare_reply: body must be non-empty");
	}
	// No length check here on purpose. X does not count UTF-16 code units: every
	// URL counts as 23 regardless of its real length, CJK and emoji count 2, and
	// the text is NFC-normalized first. A naive `body.length > 280` rejects
	// drafts X would happily accept — one link is enough to blow past 280 code
	// units while weighing 23. Rather than reimplement that spec (or vendor
	// twitter-text) we let X's own composer be the authority and report back
	// whether it will accept the draft, via `submit_blocked` below.
	const tweetUrl = normalizeXPostUrl(opts.tweetUrl);
	if (!tweetUrl) {
		throw new Error(
			`prepare_reply: invalid tweet_url / tweet_id: ${JSON.stringify(opts.tweetUrl)}`,
		);
	}

	const safeDispatch = guardXReplyDispatch(dispatcher);
	const reasonPreview = truncateHandoffReason(opts.reason);
	const { tabId, stage, bannerShown } = await prepareActivatedDraft(
		safeDispatch,
		{
			url: tweetUrl,
			body,
			allowedOrigins: X_ALLOWED_ORIGINS,
			tabUnavailable: "prepare_reply: navigate did not return tab_id",
			assertPageOpen: assertXPageOpen,
			stage: (tabId) => stageXReply(safeDispatch, tabId, body),
			// X normalizes the composer content, so a draft handed to us in NFD
			// comes back re-composed; the shared comparison accepts that.
			mismatch: (staged) =>
				`prepare_reply: composer content does not match the draft (staged ${staged.length} chars, expected ${body.length}). Nothing was submitted.`,
			banner:
				opts.banner !== false
					? buildInjectHandoffBannerExpression({ reason: reasonPreview })
					: undefined,
		},
	);

	// X's own verdict, not ours. Still `prepared: true` — the draft IS in the
	// composer and the human is about to look at it, so trimming it there beats
	// throwing away work over a limit we cannot compute correctly.
	const submitBlocked = stage.submit_enabled === false;

	return {
		prepared: true,
		tab_id: tabId,
		tweet_url: tweetUrl,
		body,
		method: "type_ref",
		staged_text: stage.staged_text,
		banner_shown: bannerShown,
		...(reasonPreview ? { reason_preview: reasonPreview } : {}),
		submitted: false,
		submit_blocked: submitBlocked,
		message: submitBlocked
			? `Reply draft staged on ${tweetUrl}, but X has Reply disabled — most likely over its weighted character limit (URLs count 23, CJK/emoji count 2). Trim it in the tab, then click Reply yourself.`
			: `Reply draft staged on ${tweetUrl}. Review and click Reply yourself — Lobu never submits.`,
	};
}

/**
 * The single chokepoint for every dispatch prepare_reply makes, the shared
 * runner's included: it refuses key presses (Enter / Cmd+Enter submits a
 * reply) and submit clicks, and strips the private guard token before
 * dispatch.
 */
export function guardXReplyDispatch(
	dispatcher: ChromeActionDispatcher,
): ChromeActionDispatcher {
	return {
		dispatch: async (action_key, action_input) => {
			if (action_key === "press_key") {
				throw new Error(
					"prepare_reply: blocked press_key — a key press can submit the reply (Enter / Cmd+Enter)",
				);
			}
			if (action_key === "click_ref") {
				if (action_input.allowed_click !== "reply_open") {
					throw new Error(
						"prepare_reply: blocked click_ref — only focusing the reply composer is allowed (never Reply/Post)",
					);
				}
			}
			const input = { ...action_input };
			delete input.allowed_click;
			return dispatcher.dispatch(action_key, input);
		},
	};
}

const EXISTING_X_REPLY_DRAFT =
	"prepare_reply: The reply composer already contains a draft; finish or clear it in X, then retry. Nothing was typed.";

/** Refuse unless the tab holds exactly one composer and it holds no draft. */
async function assertEmptyXReplyComposer(
	safeDispatch: ChromeActionDispatcher,
	tabId: number,
) {
	const { composers, holds_draft } = await readXReplyComposer<{
		composers: number;
		holds_draft: boolean | null;
	}>(safeDispatch, tabId, buildReadComposerStateExpression());
	if (typeof composers === "number" && composers > 1) {
		throw new Error(
			`prepare_reply: the tab holds ${composers} composers (another one is open over the reply), so it cannot tell which one to type into. Close the other composer, then retry. Nothing was typed.`,
		);
	}
	if (holds_draft !== false) {
		throw new Error(
			holds_draft
				? EXISTING_X_REPLY_DRAFT
				: "prepare_reply: could not read the reply composer. Nothing was typed.",
		);
	}
}

/**
 * Type the reply through the accessibility tree and read the composer back.
 * Not a DOM page program: type_ref is Chrome's own text input, which X's
 * composer accepts, and every click stays a dispatch safeDispatch can refuse.
 */
async function stageXReply(
	safeDispatch: ChromeActionDispatcher,
	tabId: number,
	body: string,
) {
	// `wait_for_load` fires long before the SPA paints — the document reports
	// readyState "complete" with an empty body. Wait on the composer itself.
	await safeDispatch.dispatch("wait_for_selector", {
		tab_id: tabId,
		selector: '[data-testid="tweetTextarea_0"]',
		timeout_ms: 15000,
		allowed_origins: X_ALLOWED_ORIGINS,
	});

	// Both click_ref and type_ref reject an accessibility ref after X re-renders
	// the document (STALE_REF). Re-extract and retry the whole focus-and-type
	// sequence once; a second stale ref still fails loudly.
	const stageDraftOnce = async () => {
		// Never write over what the user (or an earlier run) left in the reply.
		// Checked before the composer is even focused. This read covers what
		// type_ref's require_empty cannot see: X keeps attached media beside the
		// text box, not in it.
		await assertEmptyXReplyComposer(safeDispatch, tabId);
		// X pushes the reply composer below the fold whenever the post is tall,
		// one image is enough (measured 2026-08-03 on a photo post: innerHeight
		// 779, composer top 830), and the default snapshot keeps only what is in
		// the viewport. click_ref and type_ref scroll their target into view.
		const tree = await safeDispatch.dispatch<{
			tree?: XA11yNode[];
			document_epoch?: number;
		}>("get_accessibility_tree", {
			tab_id: tabId,
			filter: "interactive",
			include_offscreen: true,
			allowed_origins: X_ALLOWED_ORIGINS,
		});
		const nodes = Array.isArray(tree.tree) ? tree.tree : [];
		// The page read saw exactly one composer box; the ref must name exactly
		// one reachable box too, or the text could land in a box the read never
		// checked. A relabel or another language matches nothing and refuses.
		const candidates = nodes.filter(
			(n) =>
				n.role === "textbox" &&
				n.name?.trim().toLowerCase() === X_COMPOSER_NAME &&
				!n.obscured &&
				!n.disabled,
		);
		if (candidates.length !== 1 || typeof tree.document_epoch !== "number") {
			throw new Error(
				candidates.length > 1
					? `prepare_reply: found ${candidates.length} reply text boxes, so it cannot tell which one to type into. Close any other composer in the tab, then retry. Nothing was typed.`
					: "prepare_reply: could not locate the reply composer in the accessibility tree. Nothing was typed.",
			);
		}
		const ref = {
			ref_id: candidates[0].ref_id,
			document_epoch: tree.document_epoch,
		};
		await safeDispatch.dispatch("click_ref", {
			tab_id: tabId,
			ref,
			allowed_click: "reply_open",
			allowed_origins: X_ALLOWED_ORIGINS,
		});
		// Focusing the box is when X restores a saved draft, media included, and
		// media lands beside the box where require_empty cannot see it.
		await assertEmptyXReplyComposer(safeDispatch, tabId);
		// require_empty closes the remaining gap: text that reached the box since
		// (the user typing) is refused in the page and nothing is typed.
		let typed: { outcome?: string };
		try {
			typed = await safeDispatch.dispatch<{ outcome?: string }>("type_ref", {
				tab_id: tabId,
				ref,
				text: body,
				require_empty: true,
				clear_first: false,
				allowed_origins: X_ALLOWED_ORIGINS,
			});
		} catch (error) {
			if ((error as { code?: unknown } | null)?.code === "FIELD_NOT_EMPTY") {
				throw new Error(EXISTING_X_REPLY_DRAFT);
			}
			throw error;
		}
		if (typed.outcome === "no_change") {
			throw new Error(
				"prepare_reply: the reply composer did not take the text. Nothing was typed.",
			);
		}
	};
	try {
		await stageDraftOnce();
	} catch (error) {
		if ((error as { code?: unknown } | null)?.code !== "STALE_REF") throw error;
		await stageDraftOnce();
	}

	const read = await readXReplyComposer<{
		composers: number;
		staged_text: string | null;
		submit_enabled: boolean | null;
	}>(safeDispatch, tabId, buildReadStagedReplyExpression());
	if (read.composers !== 1) {
		throw new Error(
			`prepare_reply: the tab now holds ${read.composers ?? "no"} composers, so the typed reply could not be checked. Review the tab before posting. Nothing was submitted.`,
		);
	}
	return {
		prepared: true,
		submitted: false,
		staged_text: read.staged_text?.trim() ?? "",
		submit_enabled: read.submit_enabled,
	};
}

// ── Live DMs (browser source program) ─────────────────────────

/**
 * A neutral signed-in route for the live DM program. Opening /messages marks
 * conversations read, so the program calls the DM endpoints from here instead.
 */
const X_LIVE_MESSAGES_TAB_URL = "https://x.com/home";

const X_LIVE_MESSAGE_COLUMNS = [
	{ name: "id", type: "string" },
	{ name: "message_id", type: "string" },
	{ name: "conversation_id", type: "string" },
	{ name: "conversation_name", type: "string" },
	{ name: "sender_id", type: "string" },
	{ name: "sender_handle", type: "string" },
	{ name: "sender_name", type: "string" },
	{ name: "from_me", type: "boolean" },
	{ name: "is_group", type: "boolean" },
	{ name: "is_request", type: "boolean" },
	{ name: "text", type: "string" },
	{ name: "content_kind", type: "string" },
	{ name: "occurred_at", type: "string" },
];

async function readyXLiveTab(
	dispatcher: ChromeActionDispatcher,
): Promise<number> {
	const nav = await dispatcher.dispatch<{
		tab_id?: number;
		current_url?: string;
	}>("navigate", {
		url: X_LIVE_MESSAGES_TAB_URL,
		persistent: true,
		wait_for_load: true,
	});
	assertXPageOpen(nav.current_url);
	if (typeof nav.tab_id !== "number") {
		throw new Error("Chrome did not return an X tab id");
	}
	return nav.tab_id;
}

/** Bind source access to the account saved by the connection's browser probe. */
function requireXAccount(ctx: {
	sessionState?: Record<string, unknown> | null;
}): string {
	const account = ctx.sessionState?.account_id;
	if (typeof account !== "string" || !/^[0-9]{1,20}$/.test(account))
		throw new Error(
			"X saved account identity is unavailable; reconnect this connection",
		);
	return account;
}

/** One call into the page program, installing it first when absent or stale. */
async function invokeXDirectMessages<T>(
	dispatcher: ChromeActionDispatcher,
	tabId: number,
	op: "read" | "listen" | "send" | "readNotifications",
	input: Record<string, unknown>,
	accountId: string,
): Promise<T> {
	// A page throw fails the evaluate step, so dispatch rejects with its message.
	const result = await dispatcher.dispatch<{ value?: T }>("evaluate", {
		tab_id: tabId,
		expression: `(() => { (${xDirectMessagesProgram.toString()})(); return globalThis.__lobuXDirectMessagesV1.${op}(${inertScriptArgument({ ...input, account_id: accountId })}); })()`,
		await_promise: true,
	});
	if (!result.value)
		throw new Error(`X direct messages ${op} failed: empty response`);
	return result.value;
}

async function readXLiveMessages(
	ctx: FeedReadContext,
): Promise<FeedReadResult> {
	const message =
		"X live messages read the recent inbox in source order with the returned cursor, or one message by id:<message id>; search, offsets, sorting, matching, and time windows are unsupported";
	assertNoOffsetPaging(ctx, message);
	assertNoSort(ctx, message);
	assertNoWindow(ctx, message);
	assertNoMatch(ctx, message);
	const dispatcher = requireXBrowser(ctx);
	const accountId = requireXAccount(ctx);
	const tabId = await readyXLiveTab(dispatcher);
	const page = await invokeXDirectMessages<{
		rows: Array<Record<string, unknown>>;
		nextCursor?: string;
		hasMore: boolean;
	}>(
		dispatcher,
		tabId,
		"read",
		{
			query: ctx.query,
			cursor: ctx.cursor,
			limit: ctx.limit,
		},
		accountId,
	);
	return {
		rows: page.rows,
		columns: X_LIVE_MESSAGE_COLUMNS,
		...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
		hasMore: page.hasMore,
	};
}

/**
 * Attach the page program's listener. It checks for new DMs once a minute
 * while the browser is online and publishes `message.created` references
 * through the bridge; the checkpoint is X's own inbox update cursor.
 */
async function observeXLiveMessages(ctx: FeedObserveContext): Promise<void> {
	const dispatcher = requireXBrowser(ctx);
	const accountId = requireXAccount(ctx);
	const tabId = await readyXLiveTab(dispatcher);
	const binding = await dispatcher.dispatch<{
		bridge_id?: string;
		token?: string;
		listening?: boolean;
		subscription?: { scope_key: string };
	}>("feed_listen", { tab_id: tabId });
	if (
		!binding.bridge_id ||
		!binding.token ||
		!binding.subscription ||
		binding.listening === false
	) {
		throw new Error("The paired browser must support source subscriptions");
	}
	await invokeXDirectMessages(
		dispatcher,
		tabId,
		"listen",
		{
			checkpoint: ctx.checkpoint ?? null,
			bridge_id: binding.bridge_id,
			token: binding.token,
		},
		accountId,
	);
}

async function readXNotifications(
	ctx: FeedReadContext,
): Promise<FeedReadResult> {
	const message =
		"X notifications support source cursor pagination only; queries, windows, offsets, matching and sorting are unsupported";
	assertNoOffsetPaging(ctx, message);
	assertNoSort(ctx, message);
	assertNoWindow(ctx, message);
	assertNoMatch(ctx, message);
	if (ctx.query) throw new Error(message);
	const browser = requireXBrowser(ctx);
	const accountId = requireXAccount(ctx);
	const result = await invokeXDirectMessages<FeedReadResult>(
		browser,
		await readyXLiveTab(browser),
		"readNotifications",
		{ cursor: ctx.cursor, limit: ctx.limit },
		accountId,
	);
	return {
		rows: result.rows,
		nextCursor: result.nextCursor,
		hasMore: result.hasMore,
	};
}

async function syncXNotifications(ctx: SyncContext): Promise<SyncResult> {
	const browser = requireXBrowser(ctx);
	const accountId = requireXAccount(ctx);
	if (
		ctx.checkpoint?.notifications_account &&
		ctx.checkpoint.notifications_account !== accountId
	)
		throw new Error("X notification checkpoint belongs to another account");
	const tab = await readyXLiveTab(browser);
	const saved = ctx.checkpoint?.notifications_cursor as
		| string
		| null
		| undefined;
	const previousHead = ctx.checkpoint?.notifications_head_revision;
	let head: string | undefined;
	let catchingUp = !!saved;
	let cursor: string | undefined;
	let account: string | undefined;
	let cursorReset = false;
	const seenCursors = new Set<string>();
	const seenItems = new Set<string>();
	const events: EventEnvelope[] = [];
	for (let page = 0; page < 10; page++) {
		if (cursor) seenCursors.add(cursor);
		const result = await invokeXDirectMessages<
			FeedReadResult & { account_id: string; expired?: boolean }
		>(
			browser,
			tab,
			"readNotifications",
			{
				cursor,
				limit: 100,
				restartExpired: !cursorReset,
				metadataOnly: true,
			},
			accountId,
		);
		account = result.account_id;
		if (
			ctx.checkpoint?.notifications_account &&
			ctx.checkpoint.notifications_account !== account
		)
			throw new Error("X notification checkpoint belongs to another account");
		if (result.expired) {
			if (page === 9)
				throw new Error(
					"X notification cursor restart exceeds the page budget; retry without committing",
				);
			cursorReset = true;
			cursor = undefined;
			seenCursors.clear();
			continue;
		}
		head ??= result.rows[0]?.revision as string | undefined;
		for (const row of result.rows) {
			if (seenItems.has(String(row.id))) continue;
			seenItems.add(String(row.id));
			events.push({
				origin_id: `x_notification_${row.id}`,
				origin_type: "notification",
				payload_text: "",
				title: "X notification reference",
				source_url: String(row.url),
				occurred_at: new Date(String(row.occurred_at)),
				metadata: {
					account_id: row.account_id,
					entry_id: row.entry_id,
					notification_id: row.notification_id,
					kind: row.kind,
					actor_ids: row.actor_ids,
					tweet_ids: row.tweet_ids,
					revision: row.revision,
					timestamp_basis: row.timestamp_basis,
				},
			});
		}
		cursor = result.nextCursor;
		// Do not skip arrivals spanning multiple pages before resuming history.
		// A missing head boundary falls back to a full sweep from this position.
		if (
			catchingUp &&
			result.rows.some((row) => row.revision === previousHead)
		) {
			catchingUp = false;
			if (cursor && saved) cursor = saved;
		}
		if (!cursor) break;
		if (seenCursors.has(cursor))
			throw new Error("X notification cursor did not advance");
	}
	await ctx.commit(events, {
		notifications_cursor: cursor ?? null,
		notifications_account: account,
		notifications_head_revision: head ?? null,
	});
	return {
		status: cursor ? "more" : "complete",
		metadata: {
			items_found: events.length,
			...(cursorReset ? { cursor_reset: true } : {}),
		},
	};
}

// ── Connector ──────────────────────────────────────────────────

export default class XConnector extends ConnectorRuntime {
	readonly definition: RuntimeConnectorDefinition = {
		key: "x",
		name: "X (Twitter)",
		description:
			"Fetches tweets, browser-visible like history, bookmarks, and DMs through the X API v2 or the paired Lobu Chrome extension, reads the chronological Following timeline live through the X API, captures notification references and the accounts you follow, reads and answers DMs live in the paired browser, and likes posts or follows accounts there. Links social actors into the person and company graph.",
		version: "3.21.1",
		faviconDomain: "x.com",
		browser: {
			origins: ["https://x.com", "https://twitter.com"],
			authMethods: ["browser"],
			accountProbe: {
				url: "https://x.com/home",
				// twid is the signed-in user id, not a bearer credential or mutable handle.
				// X's account check keeps twid, so it is reported as a challenge
				// before the identity is read; a null would mark the login expired.
				expression: `(async () => {
          for (let i = 0; i < 40; i++) {
            const path = location.pathname.toLowerCase();
            if (path === ${JSON.stringify(X_ACCOUNT_CHECK_PATH)} || path.startsWith(${JSON.stringify(`${X_ACCOUNT_CHECK_PATH}/`)})) {
              return { __lobu_browser_interruption: { reason: 'challenge_required', message: ${JSON.stringify(X_ACCOUNT_CHECK_MESSAGE)} } };
            }
            const profile = document.querySelector('[data-testid=AppTabBar_Profile_Link]');
            const raw = document.cookie.split('; ').find(cookie => cookie.startsWith('twid='));
            const identity = raw ? decodeURIComponent(raw.slice(5)) : '';
            if (profile && /^u=[0-9]+$/.test(identity)) return { accountId: identity.slice(2) };
            if (/login|signup/.test(location.pathname)) return null;
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          return null;
        })()`,
			},
		},
		authSchema: {
			methods: [
				{
					type: "oauth",
					provider: "twitter",
					requiredScopes: ["tweet.read", "users.read", "offline.access"],
					optionalScopes: [
						"users.email",
						"follows.read",
						"like.read",
						"bookmark.read",
						"dm.read",
					],
					// X requires tweet.read for /2/users/me, even for identity-only login.
					loginScopes: ["users.read", "tweet.read", "users.email"],
					authorizationUrl: "https://x.com/i/oauth2/authorize",
					tokenUrl: "https://api.x.com/2/oauth2/token",
					// No userinfoUrl: declaring one routes sign-in through generic OIDC,
					// which cannot read X's nested profile. Connect gets it from the
					// server's built-in twitter provider config instead.
					tokenEndpointAuthMethod: "client_secret_basic",
					usePkce: true,
					clientIdKey: "TWITTER_CLIENT_ID",
					clientSecretKey: "TWITTER_CLIENT_SECRET",
					description:
						"Preferred auth mode. Uses the X OAuth 2.0 API for server-side syncs and login.",
					setupInstructions:
						"Create an X OAuth 2.0 app, add {{redirect_uri}} as the callback URL, then paste the client ID and client secret below.",
					loginProvisioning: {
						autoCreateConnection: false,
					},
				},
				{
					type: "browser",
					mode: "live",
				},
			],
		},
		// Declaring automationEvents replaces the eventKinds-derived catalog, so
		// every kind the sync feeds emit is listed alongside the live DM event.
		automationEvents: [
			{
				key: "message.created",
				label: "New DM",
				resourceType: "message",
				description:
					"A new X direct message reference from the paired browser. The Automation reads its content from the live messages feed, or replies in the conversation it came from.",
				filterSchema: {
					type: "object",
					properties: {
						channel_id: {
							type: "string",
							title: "Conversation",
							description: "X DM conversation ID.",
						},
					},
				},
				capabilities: { replyToSource: true },
			},
			{ key: "tweet", label: "Tweet" },
			{ key: "reply", label: "Reply" },
			{ key: "liked_tweet", label: "Liked Tweet" },
			{ key: "followed_account", label: "Followed Account" },
			{ key: "bookmark", label: "Bookmark" },
			{ key: "dm_message", label: "DM Message" },
			{ key: "notification", label: "Notification" },
		],
		feeds: {
			notifications: {
				key: "notifications",
				name: "Notifications",
				description:
					"Read the signed-in account's retained All notifications timeline and capture metadata-only references without opening the notification panel or marking items seen. Includes source-exposed grouped reactions/follows and post entries; source icon categories are retained. History is limited by X. For post entries the source date is post creation time, not an invented notification time. Requires browser authentication; this is not OS push interception.",
				read: readXNotifications,
				sync: syncXNotifications,
				eventKinds: {
					notification: {
						description:
							"A metadata-only reference to an X notification timeline item",
					},
				},
			},
			live_messages: {
				key: "live_messages",
				name: "Live messages",
				description:
					"Read recent X direct messages live from the paired browser without importing history or marking them read, page by the returned cursor, or read one message by id:<message id>. Message requests from accounts the user does not follow are included and marked is_request. Active Automations subscribe to new-message references; the browser checks once a minute while it is online and resumes from X's inbox update cursor after reconnecting. Requires a browser-authenticated X connection.",
				read: readXLiveMessages,
				observe: observeXLiveMessages,
				webhook: { mode: "trigger", events: ["message.created"] },
			},
			following_timeline: {
				key: "following_timeline",
				name: "Following Timeline (live)",
				description:
					"Read the authenticated account's chronological Following timeline through the X API without importing tweet events. Bounded by X's available recent history; does not provide window coverage or the algorithmic For You feed.",
				read: readFollowingTimeline,
				configSchema: {
					type: "object",
					additionalProperties: false,
					properties: {
						expected_account_handle: {
							type: "string",
							pattern: "^@?[A-Za-z0-9_]{1,15}$",
							description:
								"Optional account identity check. Reject reads when the authorized account has a different handle.",
						},
						public_only: {
							type: "boolean",
							default: false,
							description:
								"Return only posts whose expanded author is explicitly public. Protected or unknown authors are excluded; pagination is preserved.",
						},
					},
				},
				eventKinds: {
					tweet: {
						description: "A source-owned post from the Following timeline",
					},
					reply: {
						description: "A source-owned reply from the Following timeline",
					},
				},
			},
			tweets: {
				key: "tweets",
				name: "Tweets",
				sync: (ctx) => this.syncFeed(ctx),
				description:
					"Search and sync tweets matching a query or a specific account handle.",
				configSchema: searchConfigSchema,
				eventKinds: {
					tweet: {
						description: "A tweet (original post)",
						metadataSchema: engagementMetadataSchema,
						attributions: X_TWEET_AUTHOR_ATTRIBUTIONS,
					},
					reply: {
						description: "A reply to a tweet",
						metadataSchema: engagementMetadataSchema,
						attributions: X_TWEET_AUTHOR_ATTRIBUTIONS,
					},
				},
			},
			my_tweets: {
				key: "my_tweets",
				name: "My Posts",
				sync: (ctx) => this.syncFeed(ctx),
				description:
					"Posts and replies authored by the connected account. OAuth connections use the X API; browser-authenticated connections use the paired Chrome extension.",
				configSchema: accountTimelineConfigSchema,
				eventKinds: {
					tweet: {
						description: "An original post by the connected account",
						metadataSchema: engagementMetadataSchema,
						attributions: X_TWEET_AUTHOR_ATTRIBUTIONS,
					},
					reply: {
						description: "A reply posted by the connected account",
						metadataSchema: engagementMetadataSchema,
						attributions: X_TWEET_AUTHOR_ATTRIBUTIONS,
					},
				},
			},
			liked_tweets: {
				key: "liked_tweets",
				name: "Liked Posts",
				sync: (ctx) => this.syncFeed(ctx),
				description:
					"Posts the connected account has liked. OAuth connections use the X API; browser-authenticated connections use the paired Chrome extension for resumable cursor backfill and incremental collection.",
				configSchema: likedTweetsConfigSchema,
				eventKinds: {
					liked_tweet: {
						description: "A post liked by the connected account",
						metadataSchema: engagementMetadataSchema,
						attributions: X_LIKED_POST_ATTRIBUTIONS,
					},
				},
			},
			following: {
				key: "following",
				name: "Following",
				sync: (ctx) => this.syncFeed(ctx),
				description:
					"Accounts the connected account follows, read from its Following list in the paired Chrome browser (requires a browser-authenticated X connection). Each followed account becomes a person, or a company when X marks it a Verified Organization (Business or Government). Each run reads the newest follows plus up to pages_per_run pages further down, resuming where the last run stopped and starting over from the top after the end of the list.",
				configSchema: followingConfigSchema,
				eventKinds: {
					followed_account: {
						description: "An account the connected account follows",
						attributions: X_FOLLOWING_ATTRIBUTIONS,
					},
				},
			},
			bookmarks: {
				key: "bookmarks",
				name: "Bookmarks",
				sync: (ctx) => this.syncFeed(ctx),
				description:
					"Posts bookmarked by the connected account. OAuth connections use the X API; browser-authenticated connections use the paired Chrome extension.",
				configSchema: bookmarksConfigSchema,
				eventKinds: {
					bookmark: {
						description: "A post bookmarked by the connected account",
						metadataSchema: engagementMetadataSchema,
						attributions: X_TWEET_AUTHOR_ATTRIBUTIONS,
					},
				},
			},
			direct_messages: {
				key: "direct_messages",
				name: "Direct Messages",
				sync: (ctx) => this.syncFeed(ctx),
				description:
					"Direct message events across all conversations. OAuth connections use the X API and require dm.read; browser-authenticated connections use the paired Chrome extension on /messages. Auto-creates person entities for 1:1 counterparts.",
				configSchema: bookmarksConfigSchema,
				eventKinds: {
					dm_message: {
						description: "A direct message in a 1:1 or group conversation",
						metadataSchema: dmMetadataSchema,
						attributions: X_DM_COUNTERPARTY_ATTRIBUTIONS,
					},
				},
			},
			home_feed: {
				key: "home_feed",
				name: "Home Timeline",
				sync: (ctx) => this.syncFeed(ctx),
				description:
					"Your personalized x.com home timeline (For you + Following). Requires a separate X connection authenticated through your paired Chrome browser. Use following_timeline for source-only chronological reads through the official API.",
				configSchema: homeFeedConfigSchema,
				eventKinds: {
					tweet: {
						description: "A tweet from your personalized home timeline",
						metadataSchema: {
							...engagementMetadataSchema,
							properties: {
								...engagementMetadataSchema.properties,
								create_authors: {
									type: "boolean",
									description:
										"The connection's create_authors setting when the post was read.",
								},
							},
						},
						attributions: X_HOME_FEED_AUTHOR_ATTRIBUTIONS,
					},
				},
			},
		},
		actions: {
			set_like: {
				key: "set_like",
				name: "Set like",
				kind: "write",
				description:
					"Requires an X connection authenticated through your paired Chrome browser. Set the Like on one exact X post as the connected account and verify it after reload. An already-matching post is unchanged. Never replies, reposts or posts; selection and budgets belong to the calling Automation or agent.",
				annotations: {
					openWorldHint: true,
					destructiveHint: false,
					idempotentHint: true,
				},
				inputSchema: {
					type: "object",
					required: ["liked"],
					anyOf: [{ required: ["tweet_url"] }, { required: ["tweet_id"] }],
					additionalProperties: false,
					properties: {
						tweet_url: {
							type: "string",
							description:
								'Post URL, e.g. "https://x.com/someone/status/2083959735481716957". twitter.com URLs are accepted.',
						},
						tweet_id: {
							type: "string",
							description:
								"Numeric post id when tweet_url is omitted (the `origin_id` on X timeline events).",
						},
						liked: { type: "boolean" },
					},
				},
				outputSchema: {
					type: "object",
					properties: {
						tweet_id: { type: "string" },
						tweet_url: { type: "string" },
						liked: { type: "boolean" },
						changed: { type: "boolean" },
						verified: { type: "boolean" },
					},
				},
			},
			set_follow: {
				key: "set_follow",
				name: "Set follow",
				kind: "write",
				description:
					"Requires an X connection authenticated through your paired Chrome browser. Follow or unfollow one X account as the connected account and verify it after reload. An already-matching account is unchanged; following a protected account leaves a pending request (pending: true). Refuses the connected account itself. Selection and budgets belong to the calling Automation or agent.",
				annotations: {
					openWorldHint: true,
					destructiveHint: false,
					idempotentHint: true,
				},
				inputSchema: {
					type: "object",
					required: ["handle", "following"],
					additionalProperties: false,
					properties: {
						handle: {
							type: "string",
							description:
								'X handle with or without @, or the profile URL, e.g. "someone" or "https://x.com/someone".',
						},
						following: { type: "boolean" },
					},
				},
				outputSchema: {
					type: "object",
					properties: {
						handle: { type: "string" },
						user_id: { type: "string" },
						following: { type: "boolean" },
						pending: { type: "boolean" },
						changed: { type: "boolean" },
						verified: { type: "boolean" },
					},
				},
			},
			send_message: {
				key: "send_message",
				kind: "write",
				name: "Send DM reply",
				description:
					"Requires an X connection authenticated through your paired Chrome browser. Send a text reply into an exact existing X direct message conversation and confirm it appears there. This direct send is approved only for answering DMs on bot accounts the owner operates; public replies and posts stay draft-only through prepare_reply. Sends at most once per operation run: repeating operations.execute with the same idempotency_key returns that run's result instead of sending again. A run that fails because delivery is uncertain is not retried; check the conversation before starting a new send. The browser can recognise an earlier send only while its request ID is on the latest conversation page; matching recent text without a request ID is refused.",
				annotations: {
					destructiveHint: false,
					idempotentHint: false,
					openWorldHint: true,
				},
				inputSchema: {
					type: "object",
					required: ["conversation_id", "text"],
					additionalProperties: false,
					properties: {
						conversation_id: {
							type: "string",
							pattern: "^[0-9]{1,20}(-[0-9]{1,20})?$",
							description:
								"Exact X DM conversation ID, the conversation_id of a live_messages row.",
						},
						text: {
							type: "string",
							minLength: 1,
							maxLength: 10000,
							"x-multiline": true,
						},
					},
				},
				outputSchema: {
					type: "object",
					properties: {
						sent: { type: "boolean" },
						deduplicated: { type: "boolean" },
						id: { type: "string" },
						message_id: { type: "string" },
						conversation_id: { type: "string" },
						occurred_at: { type: "string" },
					},
				},
			},
			prepare_reply: {
				key: "prepare_reply",
				kind: "write",
				name: "Prepare reply",
				description:
					"Requires an X connection authenticated through your paired Chrome browser. Stage a reply draft after the user opens the exact X post (fill the reply composer). NEVER opens a tab or submits — the human must click Reply. No auto-post path exists.",
				annotations: {
					destructiveHint: false,
					idempotentHint: false,
					openWorldHint: true,
				},
				inputSchema: {
					type: "object",
					required: ["body"],
					anyOf: [{ required: ["tweet_url"] }, { required: ["tweet_id"] }],
					properties: {
						body: {
							type: "string",
							minLength: 1,
							"x-multiline": true,
							description:
								"Draft reply text, left in the composer for the user to edit/send. Deliberately uncapped: X counts URLs as 23 and CJK/emoji as 2, so a code-unit cap here would reject drafts X accepts. The action reports X's own verdict as submit_blocked.",
						},
						tweet_url: {
							type: "string",
							description:
								'Post URL, e.g. "https://x.com/someone/status/2083959735481716957". twitter.com URLs are accepted.',
						},
						tweet_id: {
							type: "string",
							description:
								"Numeric post id when tweet_url is omitted (this is the `origin_id` on X timeline events).",
						},
						reason: {
							type: "string",
							description:
								"Why this post is worth replying to. Shown on an in-page banner above the composer so the draft arrives with its context instead of as a bare box of text (truncated to 120 chars).",
						},
						banner: {
							type: "boolean",
							description:
								"Inject the in-page Lobu handoff banner carrying `reason` (default true).",
						},
					},
				},
				outputSchema: {
					type: "object",
					properties: {
						body: { type: "string" },
						method: { type: "string" },
						tab_id: { type: "integer" },
						message: { type: "string" },
						prepared: { type: "boolean" },
						submitted: { type: "boolean" },
						tweet_url: { type: "string" },
						staged_text: { type: "string" },
						submit_blocked: { type: "boolean" },
						banner_shown: { type: "boolean" },
						reason_preview: { type: "string" },
					},
				},
				// Org policy governs staging. Publishing still requires the human
				// to click X's Reply button: safeDispatch rejects every click_ref
				// except focusing the composer.
			},
		},
	};

	async execute(ctx: ActionContext): Promise<ActionResult> {
		try {
			if (ctx.actionKey === "set_like") {
				if (typeof ctx.input.liked !== "boolean")
					return { success: false, error: "liked must be a boolean" };
				const tweetRef =
					(typeof ctx.input.tweet_url === "string" &&
						ctx.input.tweet_url.trim()) ||
					(typeof ctx.input.tweet_id === "string" &&
						ctx.input.tweet_id.trim()) ||
					"";
				const tweetUrl = tweetRef ? normalizeXPostUrl(tweetRef) : null;
				if (!tweetUrl)
					return {
						success: false,
						error: "tweet_url or tweet_id must identify an exact X post",
					};
				const browser = requireXBrowser(ctx);
				const output = await setXLike(browser, {
					tweetUrl,
					tweetId: new URL(tweetUrl).pathname.split("/").at(-1) ?? "",
					accountId: requireXAccount(ctx),
					liked: ctx.input.liked,
				});
				return { success: true, output: { ...output } };
			}
			if (ctx.actionKey === "set_follow") {
				if (typeof ctx.input.following !== "boolean")
					return { success: false, error: "following must be a boolean" };
				const handle =
					typeof ctx.input.handle === "string"
						? parseXHandleInput(ctx.input.handle)
						: null;
				if (!handle)
					return {
						success: false,
						error: "handle must be an X handle or x.com profile URL",
					};
				const browser = requireXBrowser(ctx);
				const output = await setXFollow(browser, {
					handle,
					accountId: requireXAccount(ctx),
					following: ctx.input.following,
				});
				return { success: true, output: { ...output } };
			}
			if (ctx.actionKey === "send_message") {
				const dispatcher = requireXBrowser(ctx);
				const accountId = requireXAccount(ctx);
				const tabId = await readyXLiveTab(dispatcher);
				const output = await invokeXDirectMessages<Record<string, unknown>>(
					dispatcher,
					tabId,
					"send",
					{
						conversation_id: ctx.input.conversation_id,
						text: ctx.input.text,
						run_id: ctx.run.id,
					},
					accountId,
				);
				return { success: true, output };
			}
			if (ctx.actionKey !== "prepare_reply") {
				return { success: false, error: `Unknown action: ${ctx.actionKey}` };
			}
			const body =
				typeof ctx.input.body === "string" ? ctx.input.body.trim() : "";
			if (!body) {
				return { success: false, error: "body is required" };
			}
			const tweetRef =
				(typeof ctx.input.tweet_url === "string" &&
					ctx.input.tweet_url.trim()) ||
				(typeof ctx.input.tweet_id === "string" && ctx.input.tweet_id.trim()) ||
				"";
			if (!tweetRef) {
				return { success: false, error: "tweet_url or tweet_id is required" };
			}
			const output = await prepareXReply(requireXBrowser(ctx), {
				tweetUrl: tweetRef,
				body,
				banner: ctx.input.banner !== false,
				...(typeof ctx.input.reason === "string"
					? { reason: ctx.input.reason }
					: {}),
			});
			return { success: true, output: { ...output } };
		} catch (error) {
			// Keep a sign-in code: operation recovery reads it, never the text.
			const code = (error as { code?: unknown } | null)?.code;
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
				...(code === "AUTH_MISSING" || code === "AUTH_INVALID"
					? { error_code: code }
					: {}),
			};
		}
	}

	private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
		// Collect before committing so an authorized browser fallback cannot
		// duplicate events gathered by a partially failed OAuth attempt.
		const page = await this.collectFeed(ctx);
		await ctx.commit(page.events, page.checkpoint);
		return {
			status: "complete",
			...(page.metadata ? { metadata: page.metadata } : {}),
		};
	}

	private async collectFeed(ctx: SyncContext): Promise<XSyncPage> {
		const config = ctx.config as Record<string, unknown>;
		const checkpoint = (ctx.checkpoint ?? {}) as XCheckpoint;
		const feedKey = ctx.feedKey ?? "tweets";
		const oauthScopes = X_OAUTH_FEED_SCOPES[feedKey];

		// This feed reads the home page through the browser, regardless of
		// whether an OAuth token is present.
		if (feedKey === "home_feed") {
			return syncHomeFeedViaDomScrape(ctx, config, checkpoint);
		}

		if (feedKey === "my_tweets") {
			if (resolveSyncBackend(ctx, config, oauthScopes) === "oauth_api") {
				return syncOAuthWithOptionalFallback(
					ctx,
					config,
					() => syncMyTweetsViaOAuthApi(ctx, config, checkpoint),
					() => syncMyTweetsViaExtension(ctx, config, checkpoint),
				);
			}
			return syncMyTweetsViaExtension(ctx, config, checkpoint);
		}

		// The Following list is read in the browser only.
		if (feedKey === "following") {
			return syncFollowingViaExtension(ctx, config, checkpoint);
		}

		if (feedKey === "liked_tweets") {
			if (resolveSyncBackend(ctx, config, oauthScopes) === "oauth_api") {
				return syncOAuthWithOptionalFallback(
					ctx,
					config,
					() => syncLikedTweetsViaOAuthApi(ctx, config, checkpoint),
					() => syncLikedTweetsViaExtension(ctx, config, checkpoint),
				);
			}
			return syncLikedTweetsViaExtension(ctx, config, checkpoint);
		}

		if (feedKey === "bookmarks") {
			if (resolveSyncBackend(ctx, config, oauthScopes) === "oauth_api") {
				return syncOAuthWithOptionalFallback(
					ctx,
					config,
					() => syncBookmarksViaOAuthApi(ctx, config, checkpoint),
					() => syncBookmarksViaExtension(ctx, config, checkpoint),
				);
			}
			return syncBookmarksViaExtension(ctx, config, checkpoint);
		}

		if (feedKey === "direct_messages") {
			if (resolveSyncBackend(ctx, config, oauthScopes) === "oauth_api") {
				return syncOAuthWithOptionalFallback(
					ctx,
					config,
					() => syncDirectMessagesViaOAuthApi(ctx, config, checkpoint),
					() => syncDirectMessagesViaExtension(ctx, config, checkpoint),
				);
			}
			return syncDirectMessagesViaExtension(ctx, config, checkpoint);
		}

		// OAuth connections stay on the API even when scopes are missing; browser
		// search requires this connection's browser grant.
		if (resolveSyncBackend(ctx, config, oauthScopes) === "oauth_api") {
			return syncOAuthWithOptionalFallback(
				ctx,
				config,
				() => syncViaOAuthApi(ctx, config, checkpoint),
				() => syncSearchViaExtension(ctx, config, checkpoint),
			);
		}

		return syncSearchViaExtension(ctx, config, checkpoint);
	}
}
