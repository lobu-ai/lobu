import { normalizeXPostUrl } from "../x-draft-program";
import { beforeAll, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { stageInPage } from "./browser-draft-harness";
import { connectorSdkMock } from "./connector-sdk.mock";
import { runSync } from "./sync-harness";

// Stub @lobu/connector-sdk (it pulls in playwright) so the connector imports
// without the browser stack. Shared superset — see connector-sdk.mock.ts.
mock.module("@lobu/connector-sdk", connectorSdkMock);

// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let parseBrowserSearchResponse: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let parseBrowserTimelineResponse: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let parseBrowserTimelinePage: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let extractTweetsFromInstructions: any;
let X_HOME_INTERCEPT_PATTERN: string;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let finalizeSyncResult: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let finalizeLikedTweetsResult: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let finalizeDmSyncResult: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let parseBrowserDmResponse: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let XConnector: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let assertXPageOpen: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let prepareXReply: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let truncateHandoffReason: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let buildInjectHandoffBannerExpression: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let extractBottomCursor: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let readGraphqlCursor: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let replaceGraphqlCursor: any;
let xGraphqlInterceptPattern: typeof import("../x").xGraphqlInterceptPattern;

beforeAll(async () => {
	const mod = await import("../x");
	parseBrowserSearchResponse = mod.parseBrowserSearchResponse;
	parseBrowserTimelineResponse = mod.parseBrowserTimelineResponse;
	parseBrowserTimelinePage = mod.parseBrowserTimelinePage;
	parseBrowserDmResponse = mod.parseBrowserDmResponse;
	extractTweetsFromInstructions = mod.extractTweetsFromInstructions;
	X_HOME_INTERCEPT_PATTERN = mod.X_HOME_INTERCEPT_PATTERN;
	finalizeSyncResult = mod.finalizeSyncResult;
	finalizeLikedTweetsResult = mod.finalizeLikedTweetsResult;
	finalizeDmSyncResult = mod.finalizeDmSyncResult;
	XConnector = mod.default;
	assertXPageOpen = mod.assertXPageOpen;
	prepareXReply = mod.prepareXReply;
	truncateHandoffReason = mod.truncateHandoffReason;
	buildInjectHandoffBannerExpression = mod.buildInjectHandoffBannerExpression;
	extractBottomCursor = mod.extractBottomCursor;
	readGraphqlCursor = mod.readGraphqlCursor;
	replaceGraphqlCursor = mod.replaceGraphqlCursor;
	xGraphqlInterceptPattern = mod.xGraphqlInterceptPattern;
});

describe("X GraphQL response matching", () => {
	test("the home timeline is captured from the desktop and the phone web app", () => {
		const pattern = new RegExp(X_HOME_INTERCEPT_PATTERN);
		for (const url of [
			"https://x.com/i/api/graphql/synthetic-hash/HomeLatestTimeline?variables={}",
			"https://api.x.com/graphql/synthetic-hash/HomeTimeline",
		]) {
			expect(url).toMatch(pattern);
		}
		expect("https://api.x.com/graphql/synthetic-hash/Likes").not.toMatch(
			pattern,
		);
	});

	for (const operation of [
		"Search",
		"UserTweets",
		"UserOriginals",
		"Bookmark",
		"DM",
		"Dm",
		"Message",
		"Inbox",
	] as const) {
		test(`${operation} captures every URL-safe query-id shape`, () => {
			const pattern = new RegExp(xGraphqlInterceptPattern(operation).regex);
			for (const queryId of [
				"syntheticHash",
				"synthetic_hash",
				"synthetic-hash",
				"synthetic-hash_123",
			]) {
				expect(
					pattern.test(
						`https://x.com/i/api/graphql/${queryId}/${operation}Timeline?variables={}`,
					),
				).toBe(true);
			}
			expect(
				pattern.test(
					"https://x.com/i/api/graphql/synthetic-hash/UnrelatedTimeline",
				),
			).toBe(false);
		});
	}
});

// A tweet_results.result node in x.com's GraphQL shape. `restId`/`legacy` is
// what every timeline emits; `core.user_results.result` carries the author.
function tweetResult(
	restId: string,
	screenName: string,
	text: string,
	extra: Record<string, unknown> = {},
) {
	return {
		__typename: "Tweet",
		rest_id: restId,
		core: { user_results: { result: { core: { screen_name: screenName } } } },
		legacy: {
			id_str: restId,
			full_text: text,
			created_at: "Wed Jun 04 12:00:00 +0000 2025",
			favorite_count: 5,
			retweet_count: 1,
			reply_count: 2,
			quote_count: 0,
			conversation_id_str: restId,
			...extra,
		},
	};
}

function likesTimelineUrl(cursor?: string): string {
	return `https://x.com/i/api/graphql/hash/Likes?variables=${encodeURIComponent(
		JSON.stringify({
			userId: "1000000001",
			count: 20,
			...(cursor ? { cursor } : {}),
		}),
	)}`;
}

function likesTimelineResponse(id: string, bottomCursor?: string) {
	return {
		data: {
			user: {
				result: {
					rest_id: "1000000001",
					core: { screen_name: "testuser", name: "Test User" },
					timeline_v2: {
						timeline: {
							instructions: [
								{
									entries: [
										{
											entryId: `tweet-${id}`,
											content: {
												itemContent: {
													tweet_results: {
														result: tweetResult(
															id,
															"alice",
															`post ${id}`,
															id === "100"
																? {
																		created_at:
																			"Wed Jun 04 12:00:00 +0000 2024",
																	}
																: {},
														),
													},
												},
											},
										},
										...(bottomCursor
											? [
													{
														entryId: "cursor-bottom",
														content: {
															cursorType: "Bottom",
															value: bottomCursor,
														},
													},
												]
											: []),
									],
								},
							],
						},
					},
				},
			},
		},
	};
}

function wrapSearchInstructions(instructions: unknown[]) {
	return {
		data: {
			search_by_raw_query: { search_timeline: { timeline: { instructions } } },
		},
	};
}

describe("extractTweetsFromInstructions", () => {
	test("reads tweet items from TimelineAddEntries", () => {
		const instructions = [
			{
				entries: [
					{
						entryId: "tweet-100",
						content: {
							itemContent: {
								tweet_results: {
									result: tweetResult("100", "alice", "hello world"),
								},
							},
						},
					},
					{
						entryId: "tweet-101",
						content: {
							itemContent: {
								tweet_results: { result: tweetResult("101", "bob", "second") },
							},
						},
					},
					// A cursor entry — must be ignored, not crash.
					{
						entryId: "cursor-top-abc",
						content: { entryType: "TimelineTimelineCursor" },
					},
				],
			},
		];

		const tweets = extractTweetsFromInstructions(instructions);
		expect(tweets).toHaveLength(2);
		expect(tweets[0]).toMatchObject({
			id: "100",
			username: "alice",
			text: "hello world",
			promoted: false,
		});
		expect(tweets[1]).toMatchObject({ id: "101", username: "bob" });
	});

	test("drops promoted tweets (entryId prefix AND promotedMetadata)", () => {
		const instructions = [
			{
				entries: [
					{
						entryId: "promoted-tweet-200",
						content: {
							itemContent: {
								tweet_results: {
									result: tweetResult("200", "adbrand", "buy now"),
								},
							},
						},
					},
					{
						entryId: "tweet-201",
						content: {
							itemContent: {
								tweet_results: {
									result: {
										...tweetResult("201", "realbrand", "genuine"),
										promotedMetadata: { advertiser: "x" },
									},
								},
							},
						},
					},
					{
						entryId: "tweet-202",
						content: {
							itemContent: {
								tweet_results: {
									result: tweetResult("202", "carol", "keep me"),
								},
							},
						},
					},
				],
			},
		];

		const tweets = extractTweetsFromInstructions(instructions);
		expect(tweets.map((t: any) => t.id)).toEqual(["202"]);
	});

	test("unwraps TweetWithVisibilityResults and conversation modules", () => {
		const instructions = [
			{
				entries: [
					{
						// A visibility-limited tweet nests the real node under .tweet.
						entryId: "tweet-300",
						content: {
							itemContent: {
								tweet_results: {
									result: {
										__typename: "TweetWithVisibilityResults",
										tweet: tweetResult("300", "dave", "limited"),
									},
								},
							},
						},
					},
					{
						// A conversation thread module: root + one threaded reply.
						entryId: "conversationthread-400",
						content: {
							items: [
								{
									item: {
										itemContent: {
											tweet_results: {
												result: tweetResult("400", "eve", "root"),
											},
										},
									},
								},
								{
									item: {
										itemContent: {
											tweet_results: {
												result: tweetResult("401", "frank", "reply"),
											},
										},
									},
								},
							],
						},
					},
				],
			},
		];

		const tweets = extractTweetsFromInstructions(instructions);
		expect(tweets.map((t: any) => t.id).sort()).toEqual(["300", "400", "401"]);
	});
});

describe("parseBrowserTimelineResponse", () => {
	test("reads profile and bookmark timeline instructions", () => {
		const instructions = [
			{
				entries: [
					{
						entryId: "tweet-9",
						content: {
							itemContent: {
								tweet_results: {
									result: tweetResult("9", "alice", "profile tweet"),
								},
							},
						},
					},
				],
			},
		];

		const profile = parseBrowserTimelineResponse("https://x.com/alice", {
			data: {
				user: { result: { timeline_v2: { timeline: { instructions } } } },
			},
		});
		expect(profile).toHaveLength(1);
		expect(profile[0]).toMatchObject({ id: "9", username: "alice" });

		const bookmarks = parseBrowserTimelineResponse(
			"https://x.com/i/bookmarks",
			{
				data: { bookmark_timeline_v2: { timeline: { instructions } } },
			},
		);
		expect(bookmarks).toHaveLength(1);
		expect(bookmarks[0].text).toBe("profile tweet");
	});

	test("extracts the timeline owner and resumable bottom cursor", () => {
		const instructions = [
			{
				entries: [
					{
						entryId: "tweet-9",
						content: {
							itemContent: {
								tweet_results: {
									result: tweetResult("9", "alice", "liked post"),
								},
							},
						},
					},
					{
						entryId: "cursor-bottom-1",
						content: { cursorType: "Bottom", value: "cursor-page-2" },
					},
				],
			},
		];
		const page = parseBrowserTimelinePage(
			"https://x.com/i/api/graphql/q/Likes",
			{
				data: {
					user: {
						result: {
							rest_id: "1000000001",
							core: { screen_name: "testuser", name: "Test User" },
							timeline_v2: { timeline: { instructions } },
						},
					},
				},
			},
		);
		expect(page).toMatchObject({
			recognized: true,
			bottomCursor: "cursor-page-2",
			owner: {
				id: "1000000001",
				handle: "testuser",
				displayName: "Test User",
			},
		});
		expect(page.tweets).toHaveLength(1);
		expect(extractBottomCursor(instructions)).toBe("cursor-page-2");
	});

	test("keeps long-form text, media, links, and every post reference", () => {
		const rich = tweetResult("100", "alice", "short fallback", {
			in_reply_to_status_id_str: "90",
			conversation_id_str: "80",
			is_quote_status: true,
			entities: {
				urls: [
					{
						url: "https://t.co/a",
						expanded_url: "https://example.com/article",
						display_url: "example.com/article",
					},
				],
			},
			extended_entities: {
				media: [
					{
						type: "video",
						media_key: "7_abc",
						media_url_https: "https://pbs.twimg.com/media/preview.jpg",
						ext_alt_text: "demo video",
						original_info: { width: 1920, height: 1080 },
						video_info: {
							duration_millis: 1234,
							variants: [
								{
									content_type: "video/mp4",
									bitrate: 256000,
									url: "https://video.twimg.com/low.mp4",
								},
								{
									content_type: "video/mp4",
									bitrate: 832000,
									url: "https://video.twimg.com/high.mp4",
								},
							],
						},
					},
				],
			},
			retweeted_status_result: {
				result: tweetResult("70", "bob", "original repost"),
			},
		});
		const richResult = {
			...rich,
			note_tweet: {
				note_tweet_results: { result: { text: "complete long-form text" } },
			},
			quoted_status_result: {
				result: tweetResult("60", "carol", "quoted source"),
			},
		};
		const tweets = extractTweetsFromInstructions([
			{
				entries: [
					{
						entryId: "tweet-100",
						content: {
							itemContent: { tweet_results: { result: richResult } },
						},
					},
				],
			},
		]);
		expect(tweets[0]).toMatchObject({
			text: "complete long-form text",
			conversationId: "80",
			inReplyToId: "90",
			quotedTweetId: "60",
			repostedTweetId: "70",
			attachments: [
				{
					kind: "video",
					url: "https://video.twimg.com/high.mp4",
					preview_url: "https://pbs.twimg.com/media/preview.jpg",
					alt_text: "demo video",
					width: 1920,
					height: 1080,
					duration_ms: 1234,
				},
			],
			urls: [
				{
					url: "https://t.co/a",
					expanded_url: "https://example.com/article",
				},
			],
		});
	});
});

describe("X likes GraphQL cursor URLs", () => {
	test("replaces only the cursor in a captured same-origin request", () => {
		const url = `https://x.com/i/api/graphql/hash/Likes?variables=${encodeURIComponent(
			JSON.stringify({ userId: "1000000001", cursor: "old", count: 20 }),
		)}&features=${encodeURIComponent(JSON.stringify({ feature: true }))}`;
		const replaced = replaceGraphqlCursor(url, "next-page");
		expect(readGraphqlCursor(replaced)).toBe("next-page");
		const parsed = new URL(replaced);
		expect(JSON.parse(parsed.searchParams.get("features")!)).toEqual({
			feature: true,
		});
	});

	test("accepts a captured twitter.com request", () => {
		const url = `https://api.twitter.com/graphql?variables=${encodeURIComponent(
			JSON.stringify({ cursor: "old" }),
		)}`;
		expect(readGraphqlCursor(replaceGraphqlCursor(url, "next"))).toBe("next");
	});

	test("refuses a captured request outside X", () => {
		const url = `https://evil.example/graphql?variables=${encodeURIComponent(
			JSON.stringify({ cursor: "old" }),
		)}`;
		expect(() => replaceGraphqlCursor(url, "next")).toThrow(/non-X request/i);
	});
});

describe("parseBrowserSearchResponse", () => {
	test("reads search_by_raw_query instructions", () => {
		const hit = tweetResult("1", "alice", "search hit");
		hit.core.user_results.result = {
			core: { screen_name: "alice" },
			avatar: {
				image_url: "https://pbs.twimg.com/profile_images/1/synthetic_normal.jpg",
			},
		} as never;
		const json = wrapSearchInstructions([
			{
				entries: [
					{
						entryId: "tweet-1",
						content: {
							itemContent: {
								tweet_results: {
									result: hit,
								},
							},
						},
					},
				],
			},
		]);
		const tweets = parseBrowserSearchResponse("https://x.com/search?q=x", json);
		expect(tweets).toHaveLength(1);
		expect(tweets[0]).toMatchObject({
			id: "1",
			username: "alice",
			text: "search hit",
			authorAvatarUrl:
				"https://pbs.twimg.com/profile_images/1/synthetic_normal.jpg",
		});
	});

	test("returns [] for an unrelated response shape", () => {
		expect(parseBrowserSearchResponse("https://x.com/", { data: {} })).toEqual(
			[],
		);
	});
});

describe("finalizeSyncResult", () => {
	test("dedupes by id, sorts newest-first, advances checkpoint to newest", () => {
		const tweets = [
			{
				id: "3",
				text: "c",
				username: "a",
				publishedAt: new Date("2025-06-03T00:00:00Z"),
			},
			{
				id: "1",
				text: "a",
				username: "a",
				publishedAt: new Date("2025-06-01T00:00:00Z"),
			},
			{
				id: "3",
				text: "c-dupe",
				username: "a",
				publishedAt: new Date("2025-06-03T00:00:00Z"),
			},
			{
				id: "2",
				text: "b",
				username: "a",
				publishedAt: new Date("2025-06-02T00:00:00Z"),
			},
		];
		const res = finalizeSyncResult(tweets as any, {}, { backend: "extension" });

		expect(res.events.map((e: any) => e.origin_id)).toEqual(["3", "2", "1"]);
		expect(res.checkpoint).toMatchObject({ last_tweet_id: "3" });
		expect(res.metadata).toMatchObject({
			items_found: 3,
			items_skipped: 1,
			backend: "extension",
		});
	});

	test("drops the tweet equal to the checkpoint boundary", () => {
		const tweets = [
			{
				id: "5",
				text: "seen",
				username: "a",
				publishedAt: new Date("2025-06-05T00:00:00Z"),
			},
		];
		const res = finalizeSyncResult(tweets as any, { last_tweet_id: "5" }, {});
		expect(res.events).toHaveLength(0);
		expect(res.checkpoint.last_tweet_id).toBe("5");
	});

	test("can stamp a custom origin_type for liked posts and bookmarks", () => {
		const tweets = [
			{
				id: "9",
				text: "liked",
				username: "alice",
				publishedAt: new Date("2025-06-01T00:00:00Z"),
			},
		];
		const liked = finalizeSyncResult(
			tweets as any,
			{},
			{},
			{
				originType: "liked_tweet",
			},
		);
		expect(liked.events[0].origin_type).toBe("liked_tweet");
		expect(liked.events[0].attachments).toBeUndefined();

		const bookmarked = finalizeSyncResult(
			tweets as any,
			{},
			{},
			{
				originType: "bookmark",
			},
		);
		expect(bookmarked.events[0].origin_type).toBe("bookmark");
	});

	test("preserves prior checkpoint when nothing new was emitted", () => {
		const res = finalizeSyncResult(
			[],
			{ last_tweet_id: "7", last_timestamp: "old" },
			{},
		);
		expect(res.checkpoint).toMatchObject({
			last_tweet_id: "7",
			last_timestamp: "old",
		});
	});
});

describe("finalizeLikedTweetsResult", () => {
	test("emits complete liked-post evidence and a resumable historical checkpoint", () => {
		const tweets = [
			{
				id: "100",
				text: "liked reply with media",
				username: "alice",
				authorId: "10",
				authorDisplayName: "Alice",
				likes: 12,
				retweets: 3,
				replies: 4,
				quotes: 2,
				publishedAt: new Date("2025-06-01T00:00:00Z"),
				isRetweet: false,
				isReply: true,
				isQuote: true,
				conversationId: "90",
				inReplyToId: "90",
				quotedTweetId: "80",
				attachments: [
					{
						kind: "image",
						url: "https://pbs.twimg.com/media/a.jpg",
						alt_text: "diagram",
					},
				],
				likedByUserId: "1000000001",
				likedByHandle: "testuser",
				likedByDisplayName: "Test User",
			},
		];
		const result = finalizeLikedTweetsResult(
			tweets,
			{},
			{ backend: "extension" },
			{
				status: "in_progress",
				nextCursor: "page-2",
				pagesRead: 1,
				historicalItemsRead: 1,
			},
		);
		expect(result.events[0]).toMatchObject({
			origin_id: "100",
			origin_type: "liked_tweet",
			origin_parent_id: "90",
			attachments: [
				{
					kind: "image",
					url: "https://pbs.twimg.com/media/a.jpg",
					alt_text: "diagram",
				},
			],
			metadata: {
				author_id: "10",
				author_handle: "alice",
				liked_by_id: "1000000001",
				liked_by_handle: "testuser",
				conversation_id: "90",
				in_reply_to_id: "90",
				quoted_tweet_id: "80",
			},
		});
		expect(result.checkpoint).toMatchObject({
			last_tweet_id: "100",
			likes_backfill_cursor: "page-2",
			likes_backfill_status: "in_progress",
			likes_backfill_pages: 1,
			likes_oldest_tweet_id: "100",
		});
	});

	test("removes the cursor only after a liked-post boundary is complete", () => {
		const result = finalizeLikedTweetsResult(
			[],
			{
				likes_backfill_cursor: "old-cursor",
				likes_backfill_pages: 4,
				likes_oldest_tweet_id: "100",
			},
			{},
			{
				status: "complete",
				pagesRead: 1,
				historicalItemsRead: 0,
			},
		);
		expect(result.checkpoint.likes_backfill_cursor).toBeUndefined();
		expect(result.checkpoint.likes_backfill_status).toBe("complete");
		expect(result.checkpoint.likes_backfill_completed_at).toBeDefined();
	});

	test("keeps a fresh empty capture retryable", () => {
		const result = finalizeLikedTweetsResult(
			[],
			{
				likes_backfill_cursor: "old-cursor",
				likes_backfill_pages: 4,
			},
			{},
			{
				status: "complete",
				pagesRead: 1,
				historicalItemsRead: 0,
			},
		);
		expect(result.checkpoint.likes_backfill_cursor).toBe("old-cursor");
		expect(result.checkpoint.likes_backfill_status).toBe("in_progress");
		expect(result.checkpoint.likes_backfill_completed_at).toBeUndefined();
		expect(result.metadata.collection_status).toBe("in_progress");
	});

	test("does not downgrade an already-completed empty incremental run", () => {
		const completedAt = "2025-06-01T00:00:00Z";
		const result = finalizeLikedTweetsResult(
			[],
			{
				likes_backfill_status: "complete",
				likes_backfill_completed_at: completedAt,
			},
			{},
			{
				status: "complete",
				pagesRead: 0,
				historicalItemsRead: 0,
			},
		);
		expect(result.checkpoint.likes_backfill_status).toBe("complete");
		expect(result.checkpoint.likes_backfill_completed_at).toBe(completedAt);
	});
});

describe("XConnector definition", () => {
	test("keeps sign-in separate from source access", () => {
		const oauth = new XConnector().definition.authSchema.methods.find(
			(method) => method.type === "oauth",
		);
		expect(oauth).toMatchObject({
			loginScopes: ["users.read", "tweet.read", "users.email"],
			loginProvisioning: { autoCreateConnection: false },
			requiredScopes: ["tweet.read", "users.read", "offline.access"],
			authorizationUrl: "https://x.com/i/oauth2/authorize",
			tokenUrl: "https://api.x.com/2/oauth2/token",
			usePkce: true,
		});
		// X nests its profile under `data`, so sign-in uses Better Auth's built-in twitter provider.
		expect(oauth).not.toHaveProperty("userinfoUrl");
	});

	test("verifies the stable signed-in id and ignores a stale cookie on the login page", async () => {
		const probe = new Function(
			"document",
			"location",
			`return ${new XConnector().definition.browser.accountProbe.expression}`,
		);
		const document = {
			cookie: "twid=u%3D123456",
			querySelector: () => ({ getAttribute: () => "/renamed-handle" }),
		};
		expect(await probe(document, { pathname: "/home" })).toEqual({
			accountId: "123456",
		});
		expect(
			await probe(
				{ ...document, querySelector: () => null },
				{ pathname: "/login" },
			),
		).toBeNull();
	});

	// X keeps the session (twid cookie) on a locked account and redirects
	// x.com/home to its check page. A null here moves the connection to
	// pending_auth and tells the user to sign in, which does not unlock it.
	test("reports X's account check as a challenge, not a sign-out", async () => {
		const probe = new Function(
			"document",
			"location",
			`return ${new XConnector().definition.browser.accountProbe.expression}`,
		);
		expect(
			await probe(
				{ cookie: "twid=u%3D123456", querySelector: () => null },
				{ pathname: "/account/access" },
			),
		).toEqual({
			__lobu_browser_interruption: {
				reason: "challenge_required",
				message: expect.stringContaining("x.com/account/access"),
			},
		});
	});
	test("declares search, account, and extension-only home timeline feeds", () => {
		const def = new XConnector().definition;
		expect(def.key).toBe("x");
		expect(Object.keys(def.feeds).sort()).toEqual([
			"bookmarks",
			"direct_messages",
			"following",
			"following_timeline",
			"home_feed",
			"liked_tweets",
			"live_messages",
			"my_tweets",
			"notifications",
			"tweets",
		]);
		expect(def.feeds.direct_messages.requiredScopes).toBeUndefined();
		expect(
			def.feeds.tweets.eventKinds.tweet.attributions?.[0]?.target.identities?.map(
				(i: { namespace: string }) => i.namespace,
			),
		).toEqual(["x_user_id", "x_handle"]);
		expect(def.feeds.tweets.eventKinds.tweet.attributions?.[0]).toMatchObject({
			role: "authored_by",
			target: { entityType: "person" },
		});
		expect(
			def.feeds.direct_messages.eventKinds.dm_message.attributions,
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "authored_by" }),
				expect.objectContaining({ role: "about" }),
			]),
		);
		expect(def.feeds.liked_tweets.requiredScopes).toBeUndefined();
		expect(def.feeds.liked_tweets.configSchema.required).toBeUndefined();
		expect(
			def.feeds.liked_tweets.configSchema.properties.backfill_pages_per_run
				.type,
		).toBe("integer");
		expect(
			def.feeds.liked_tweets.eventKinds.liked_tweet.attributions.map(
				(rule: { name?: string }) => rule.name,
			),
		).toEqual(["author", "liker"]);
		expect(
			def.feeds.liked_tweets.eventKinds.liked_tweet.relationships,
		).toBeUndefined();
		expect(def.feeds.bookmarks.requiredScopes).toBeUndefined();
		expect(def.feeds.home_feed.description).toMatch(/home timeline/i);
		// Extension is the browser fallback method (no public API for the timeline).
		const browserMethod = def.authSchema.methods.find(
			(m: any) => m.type === "browser" && m.mode === "live",
		);
		expect(browserMethod).toBeDefined();
	});
});

describe("parseBrowserDmResponse", () => {
	test("extracts DM messages from inbox timeline entries", () => {
		const messages = parseBrowserDmResponse("https://x.com/messages", {
			data: {
				viewer_v2: {
					user_results: { result: { rest_id: "999" } },
				},
				user_events: {
					timeline: {
						instructions: [
							{
								entries: [
									{
										content: {
											message: {
												id: "dm-1",
												conversation_id: "111-999",
												message_data: {
													text: "hey there",
													time: "Wed Jun 04 12:00:00 +0000 2025",
													sender_id: "111",
													sender_screen_name: "alice",
													sender_name: "Alice",
												},
											},
										},
									},
								],
							},
						],
					},
				},
			},
		});

		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatchObject({
			id: "dm-1",
			text: "hey there",
			senderId: "111",
			senderHandle: "alice",
			fromMe: false,
			participantId: "111",
			participantHandle: "alice",
		});
	});
});

describe("XConnector browser-first routing", () => {
	test.each([
		"like.read tweet.read users.read",
		"tweet.read users.read",
		undefined,
	])("keeps an existing OAuth Likes feed on the API path with scopes %s", async (scope) => {
		const originalFetch = globalThis.fetch;
		const requested: string[] = [];
		globalThis.fetch = mock(async (input: RequestInfo | URL) => {
			const url = String(input);
			requested.push(url);
			if (url.includes("/2/users/me")) {
				return new Response(
					JSON.stringify({ data: { id: "1000000001", username: "testuser" } }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/2/users/1000000001/liked_tweets")) {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "500",
								text: "liked through OAuth",
								author_id: "123",
								created_at: "2026-08-23T12:00:00.000Z",
								public_metrics: {},
							},
						],
						includes: { users: [{ id: "123", username: "alice" }] },
						meta: {},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		try {
			const connector = new XConnector();
			const result = await runSync(connector, {
				feedKey: "liked_tweets",
				config: {},
				checkpoint: {},
				credentials: {
					provider: "twitter",
					accessToken: "oauth-token",
					scope,
				},
				entityIds: [],
			});

			expect(result.metadata.backend).toBe("oauth_api");
			expect(result.events).toEqual([
				expect.objectContaining({
					origin_id: "500",
					origin_type: "liked_tweet",
				}),
			]);
			expect(requested.some((url) => url.includes("/liked_tweets"))).toBeTrue();
			// Both actors must land in metadata: the `liker` attribution reads
			// liked_by_*, the `author` attribution reads author_*. A missing liker
			// silently halves the feed's people graph on the OAuth backend.
			expect(result.events[0].metadata).toMatchObject({
				author_id: "123",
				author_handle: "alice",
				liked_by_id: "1000000001",
				liked_by_handle: "testuser",
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test.each([
		["liked_tweets", "like.read", "/2/users/1000000001/liked_tweets"],
		["bookmarks", "bookmark.read", "/2/users/1000000001/bookmarks"],
		["direct_messages", "dm.read", "/2/dm_events"],
	])("a %s OAuth sync stops re-reading at the list it already has", async (feedKey, scope, path) => {
		const originalFetch = globalThis.fetch;
		// Newest first, 100 a page: 1,000 rows are ten pages.
		let list = Array.from({ length: 1000 }, (_, i) => String(5000 - i));
		let requests: string[] = [];
		globalThis.fetch = mock(async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			requests.push(url.pathname);
			if (url.pathname === "/2/users/me") {
				return Response.json({ data: { id: "1000000001", username: "testuser" } });
			}
			expect(url.pathname).toBe(path);
			const start = Number(url.searchParams.get("pagination_token") ?? 0);
			const next = start + 100;
			return Response.json({
				data: list.slice(start, next).map((id) => ({
					id,
					text: `Row ${id}`,
					created_at: "2026-01-01T00:00:00.000Z",
					sender_id: "1000000002",
					dm_conversation_id: "1000000001-1000000002",
					event_type: "MessageCreate",
				})),
				meta: next < list.length ? { next_token: String(next) } : {},
			});
		}) as typeof fetch;

		let checkpoint: Record<string, unknown> | null = null;
		const sync = async (config = {}) => {
			requests = [];
			const result = await runSync(new XConnector(), {
				feedKey,
				config,
				checkpoint,
				credentials: {
					provider: "twitter",
					accessToken: "oauth-token",
					scope: `${scope} tweet.read users.read`,
				},
				entityIds: [],
			});
			checkpoint = result.checkpoint;
			return {
				ids: result.events.map((event) => event.origin_id),
				pages: requests.filter((pathname) => pathname === path).length,
			};
		};
		try {
			// A checkpoint from before the list head was stored reads everything once.
			checkpoint = { last_tweet_id: "5000", last_dm_event_id: "5000" };
			expect((await sync()).pages).toBe(10);

			// Nothing new: two pages, so counters on recent rows still refresh.
			const idle = await sync();
			expect(idle.pages).toBe(2);
			expect(idle.ids.length).toBeGreaterThanOrEqual(199);

			// Arrivals across several pages are all read before the known row.
			list = [...Array.from({ length: 250 }, (_, i) => String(5250 - i)), ...list];
			const arrivals = await sync();
			expect(arrivals.pages).toBe(3);
			for (let id = 5001; id <= 5250; id++) expect(arrivals.ids).toContain(String(id));

			// The known row is gone, or more pages are asked for: read them all.
			list = list.slice(1);
			expect((await sync()).pages).toBe(10);
			expect((await sync()).pages).toBe(2);
			expect((await sync({ max_scrolls: 12 })).pages).toBe(12);
			expect((await sync({ max_scrolls: 12 })).pages).toBe(2);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test.each([
		["my_tweets", {}, []],
		["liked_tweets", {}, []],
		["my_tweets", { account_handle: "@testuser" }, []],
		["my_tweets", { account_handle: "Other" }, ["/2/users/by/username/Other"]],
	])("%s with %j reads the signed-in user once", async (feedKey, config, lookups) => {
		const originalFetch = globalThis.fetch;
		const requests: string[] = [];
		globalThis.fetch = mock(async (input: RequestInfo | URL) => {
			const { pathname } = new URL(String(input));
			requests.push(pathname);
			if (pathname === "/2/users/me") {
				return Response.json({ data: { id: "1000000001", username: "TestUser" } });
			}
			if (pathname.startsWith("/2/users/by/username/")) {
				return Response.json({ data: { id: "1000000009" } });
			}
			return Response.json({ data: [], meta: {} });
		}) as typeof fetch;
		try {
			await runSync(new XConnector(), {
				feedKey,
				config,
				checkpoint: null,
				credentials: {
					provider: "twitter",
					accessToken: "oauth-token",
					scope: "like.read tweet.read users.read",
				},
				entityIds: [],
			});
			const owner = lookups.length > 0 ? "1000000009" : "1000000001";
			expect(requests).toEqual([
				"/2/users/me",
				...lookups,
				`/2/users/${owner}/${feedKey === "my_tweets" ? "tweets" : feedKey}`,
			]);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("carries extension backfill checkpoint state through an OAuth run", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = mock(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/2/users/me")) {
				return new Response(
					JSON.stringify({ data: { id: "1000000001", username: "testuser" } }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/liked_tweets")) {
				return new Response(JSON.stringify({ data: [], meta: {} }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch;

		try {
			const connector = new XConnector();
			const result = await runSync(connector, {
				feedKey: "liked_tweets",
				config: {},
				checkpoint: {
					likes_backfill_cursor: "resume-cursor",
					likes_backfill_status: "in_progress",
					likes_backfill_pages: 4,
					likes_oldest_tweet_id: "7",
				},
				credentials: {
					provider: "twitter",
					accessToken: "oauth-token",
					scope: "like.read tweet.read users.read",
				},
				entityIds: [],
			});

			// An OAuth run must not erase the resumable browser backfill state, or
			// the next extension run restarts the whole history from scratch.
			expect(result.checkpoint).toMatchObject({
				likes_backfill_cursor: "resume-cursor",
				likes_backfill_status: "in_progress",
				likes_backfill_pages: 4,
				likes_oldest_tweet_id: "7",
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("distinguishes a missing Likes response from a parser shape mismatch", async () => {
		const connector = new XConnector();
		const dispatcher = {
			dispatch: async () => ({ result: { responses: [] } }),
		};

		await expect(
			runSync(connector, {
				feedKey: "liked_tweets",
				config: {
					account_handle: "testuser",
					use_extension: true,
					backfill_pages_per_run: 1,
				},
				checkpoint: {},
				credentials: {},
				entityIds: [],
				browser: dispatcher,
			}),
		).rejects.toThrow(/captured no matching GraphQL responses/i);
	});

	test("reports only bounded key paths when the live Likes shape changes", async () => {
		const connector = new XConnector();
		const dispatcher = {
			dispatch: async () => ({
				result: {
					responses: [
						{
							url: "https://x.com/i/api/graphql/hash-with-dash/Likes",
							body: JSON.stringify({
								data: {
									account: {
										likesTimeline: [],
										privateValue: "never include this value",
										...Object.fromEntries(
											Array.from({ length: 30 }, (_, index) => [
												`z${String(index).padStart(2, "0")}`,
												index,
											]),
										),
									},
								},
							}),
						},
					],
				},
			}),
		};

		let message = "";
		try {
			await runSync(connector, {
				feedKey: "liked_tweets",
				config: {
					account_handle: "testuser",
					use_extension: true,
					backfill_pages_per_run: 1,
				},
				checkpoint: {},
				credentials: {},
				entityIds: [],
				browser: dispatcher,
			});
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}

		expect(message).toContain("captured 1 matching response(s)");
		expect(message).toContain("data.account.likesTimeline[]");
		expect(message).not.toContain("never include this value");
		const shape = message.match(/\(keys=([^)]*)\)/)?.[1];
		expect(shape?.split(",")).toHaveLength(20);
	});

	test("collects signed-in likes with the liker identity", async () => {
		const instructions = [
			{
				entries: [
					{
						entryId: "tweet-500",
						content: {
							itemContent: {
								tweet_results: {
									result: tweetResult("500", "alice", "liked by tester"),
								},
							},
						},
					},
				],
			},
		];
		const dispatcher = {
			dispatch: async () => ({
				result: {
					responses: [
						{
							body: JSON.stringify({
								data: {
									user: {
										result: {
											rest_id: "1000000001",
											core: {
												screen_name: "testuser",
												name: "Test User",
											},
											timeline_v2: { timeline: { instructions } },
										},
									},
								},
							}),
						},
					],
				},
			}),
		};
		const connector = new XConnector();
		const result = await runSync(connector, {
			feedKey: "liked_tweets",
			config: {
				account_handle: "testuser",
				use_extension: true,
				backfill_pages_per_run: 1,
			},
			checkpoint: {},
			credentials: {},
			entityIds: [],
			browser: dispatcher,
		});
		expect(result.events).toHaveLength(1);
		expect(result.events[0]).toMatchObject({
			origin_id: "500",
			origin_type: "liked_tweet",
			metadata: {
				author_handle: "alice",
				liked_by_id: "1000000001",
				liked_by_handle: "testuser",
				liked_by_name: "Test User",
			},
		});
		expect(result.metadata.collection_status).toBe("complete");
	});

	test("retries after a recognized but empty first Likes page", async () => {
		const dispatcher = {
			dispatch: async () => ({
				result: {
					responses: [
						{
							url: likesTimelineUrl(),
							body: JSON.stringify({
								data: {
									user: {
										result: {
											timeline_v2: { timeline: { instructions: [] } },
										},
									},
								},
							}),
						},
					],
				},
			}),
		};

		const result = await runSync(new XConnector(), {
			feedKey: "liked_tweets",
			config: {
				account_handle: "testuser",
				use_extension: true,
				backfill_pages_per_run: 1,
			},
			checkpoint: {},
			credentials: {},
			entityIds: [],
			browser: dispatcher,
		});

		expect(result.events).toHaveLength(0);
		expect(result.metadata.collection_status).toBe("in_progress");
		expect(result.checkpoint.likes_backfill_status).toBe("in_progress");
		expect(result.checkpoint.likes_backfill_completed_at).toBeUndefined();
	});

	test("counts the initial page toward the incremental page budget", async () => {
		const calls: string[] = [];
		const dispatcher = {
			dispatch: async (action: string) => {
				calls.push(action);
				if (action === "navigate") {
					return {
						tab_id: 42,
						result: {
							responses: [
								{
									url: likesTimelineUrl(),
									body: JSON.stringify(
										likesTimelineResponse("500", "older-cursor"),
									),
								},
							],
						},
					};
				}
				return {};
			},
		};

		const result = await runSync(new XConnector(), {
			feedKey: "liked_tweets",
			config: {
				account_handle: "testuser",
				use_extension: true,
				incremental_pages: 1,
			},
			checkpoint: { likes_backfill_status: "complete" },
			credentials: {},
			entityIds: [],
			browser: dispatcher,
		});

		expect(result.events.map((event: any) => event.origin_id)).toEqual(["500"]);
		expect(calls).not.toContain("network_intercept_replay");
	});

	test("resumes historical likes from the checkpointed GraphQL cursor", async () => {
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		let drainCount = 0;
		const dispatcher = {
			dispatch: async (action: string, input: Record<string, unknown>) => {
				calls.push({ action, input });
				if (action === "navigate") {
					return {
						tab_id: 42,
						result: {
							responses: [
								{
									url: likesTimelineUrl(),
									body: JSON.stringify(
										likesTimelineResponse("500", "fresh-cursor"),
									),
								},
							],
						},
					};
				}
				if (action === "network_intercept_replay") {
					return { ok: true, status: 200 };
				}
				if (action === "network_intercept_drain") {
					drainCount += 1;
					if (drainCount === 1) {
						return {
							result: {
								responses: [
									{
										url: likesTimelineUrl("resume-cursor"),
										body: JSON.stringify(
											likesTimelineResponse("200", "deep-cursor"),
										),
									},
									// A late duplicate of the newest page must not move the
									// checkpoint back from deep-cursor to fresh-cursor.
									{
										url: likesTimelineUrl(),
										body: JSON.stringify(
											likesTimelineResponse("500", "fresh-cursor"),
										),
									},
								],
							},
						};
					}
					return {
						result: {
							responses: [
								{
									url: likesTimelineUrl("deep-cursor"),
									body: JSON.stringify(likesTimelineResponse("100")),
								},
							],
						},
					};
				}
				return {};
			},
		};
		const connector = new XConnector();
		const result = await runSync(connector, {
			feedKey: "liked_tweets",
			config: {
				account_handle: "testuser",
				use_extension: true,
				backfill_pages_per_run: 2,
			},
			checkpoint: {
				likes_backfill_cursor: "resume-cursor",
				likes_backfill_status: "in_progress",
				likes_backfill_pages: 3,
			},
			credentials: {},
			entityIds: [],
			browser: dispatcher,
		});
		const replays = calls.filter(
			(call) => call.action === "network_intercept_replay",
		);
		expect(replays.map((call) => call.input)).toEqual([
			expect.objectContaining({
				session_id: "test-network-session",
				url: likesTimelineUrl("resume-cursor"),
			}),
			expect.objectContaining({
				session_id: "test-network-session",
				url: likesTimelineUrl("deep-cursor"),
			}),
		]);
		expect(JSON.stringify(replays)).not.toMatch(/authorization|csrf|cookie/i);
		expect(result.events.map((event: any) => event.origin_id).sort()).toEqual([
			"100",
			"200",
			"500",
		]);
		expect(result.metadata).toMatchObject({
			collection_status: "complete",
			pages_requested: 2,
			pages_received: 2,
			pages_unconfirmed: 0,
			backfill_pages_this_run: 2,
			backfill_items_this_run: 2,
		});
		expect(result.checkpoint).toMatchObject({
			likes_backfill_status: "complete",
			likes_backfill_pages: 5,
			likes_oldest_tweet_id: "100",
		});
		expect(result.checkpoint.likes_backfill_cursor).toBeUndefined();
	});

	for (const scenario of [
		{
			name: "keeps a retryable cursor when the final replay response is late",
			replayResult: { ok: true, status: 200 },
			replayThrows: false,
			parserErrors: [],
			checkpoint: {},
			expectedCursor: "retry-cursor",
			expectedEvents: ["500"],
			expectedPages: { requested: 1, received: 0, unconfirmed: 1 },
			drainResponses: [],
		},
		{
			name: "keeps collected likes when cursor replay is rejected",
			replayResult: { ok: false, status: 429 },
			replayThrows: false,
			parserErrors: ["X likes cursor request failed (429)"],
			checkpoint: {},
			expectedCursor: "retry-cursor",
			expectedEvents: ["500"],
			expectedPages: { requested: 1, received: 0, unconfirmed: 1 },
			drainResponses: [],
		},
		{
			name: "keeps a resumed cursor when its replay is rejected",
			replayResult: { ok: false, status: 429 },
			replayThrows: false,
			parserErrors: ["X likes cursor request failed (429)"],
			checkpoint: {
				likes_backfill_cursor: "resume-cursor",
				likes_backfill_status: "in_progress",
			},
			expectedCursor: "resume-cursor",
			expectedEvents: ["500"],
			expectedPages: { requested: 1, received: 0, unconfirmed: 1 },
			drainResponses: [],
		},
		{
			name: "counts a retried in-flight cursor once",
			replayResult: { ok: true, status: 200 },
			replayThrows: false,
			parserErrors: [],
			checkpoint: {
				likes_backfill_cursor: "resume-cursor",
				likes_backfill_status: "in_progress",
			},
			expectedCursor: "deep-cursor",
			expectedEvents: ["200", "400", "500"],
			expectedPages: { requested: 1, received: 1, unconfirmed: 0 },
			drainResponses: [
				[
					{
						url: likesTimelineUrl(),
						body: JSON.stringify(likesTimelineResponse("400", "fresh-cursor")),
					},
				],
				[
					{
						url: likesTimelineUrl("resume-cursor"),
						body: JSON.stringify(likesTimelineResponse("200", "deep-cursor")),
					},
				],
			],
		},
		{
			name: "keeps a resumed cursor when GraphQL returns partial data with errors",
			replayResult: { ok: true, status: 200 },
			replayThrows: false,
			parserErrors: ["rate limited"],
			checkpoint: {
				likes_backfill_cursor: "resume-cursor",
				likes_backfill_status: "in_progress",
			},
			expectedCursor: "resume-cursor",
			expectedEvents: ["500"],
			expectedPages: { requested: 1, received: 0, unconfirmed: 1 },
			drainResponses: [
				[
					{
						url: likesTimelineUrl("resume-cursor"),
						body: JSON.stringify({
							...likesTimelineResponse("200", "deep-cursor"),
							errors: [{ message: "rate limited" }],
						}),
					},
				],
			],
		},
		{
			name: "keeps a resumed cursor when replay transport fails",
			replayResult: { ok: false, status: 0 },
			replayThrows: true,
			parserErrors: ["X likes cursor request failed (transport_error)"],
			checkpoint: {
				likes_backfill_cursor: "resume-cursor",
				likes_backfill_status: "in_progress",
			},
			expectedCursor: "resume-cursor",
			expectedEvents: ["500"],
			expectedPages: { requested: 1, received: 0, unconfirmed: 1 },
			drainResponses: [],
		},
		{
			name: "keeps collected likes when the captured cursor URL cannot be rewritten",
			initialUrl: "https://x.com/i/api/graphql/hash/Likes",
			replayResult: { ok: true, status: 200 },
			replayThrows: false,
			parserErrors: ["X likes cursor rewrite failed"],
			checkpoint: {},
			expectedCursor: "retry-cursor",
			expectedEvents: ["500"],
			expectedPages: { requested: 1, received: 0, unconfirmed: 1 },
			drainResponses: [],
		},
	]) {
		test(scenario.name, async () => {
			let drainCount = 0;
			const dispatcher = {
				dispatch: async (action: string) => {
					if (action === "navigate") {
						return {
							tab_id: 42,
							result: {
								responses: [
									{
										url: scenario.initialUrl ?? likesTimelineUrl(),
										body: JSON.stringify(
											likesTimelineResponse("500", "retry-cursor"),
										),
									},
								],
							},
						};
					}
					if (action === "network_intercept_replay") {
						if (scenario.replayThrows) throw new Error("network down");
						return scenario.replayResult;
					}
					if (action === "network_intercept_drain") {
						return {
							result: {
								responses: scenario.drainResponses[drainCount++] ?? [],
							},
						};
					}
					return {};
				},
			};

			const result = await runSync(new XConnector(), {
				feedKey: "liked_tweets",
				config: {
					account_handle: "testuser",
					use_extension: true,
					backfill_pages_per_run: 2,
				},
				checkpoint: scenario.checkpoint,
				credentials: {},
				entityIds: [],
				browser: dispatcher,
			});

			expect(result.events.map((event: any) => event.origin_id).sort()).toEqual(
				scenario.expectedEvents,
			);
			expect(result.metadata).toMatchObject({
				collection_status: "in_progress",
				pages_requested: scenario.expectedPages.requested,
				pages_received: scenario.expectedPages.received,
				pages_unconfirmed: scenario.expectedPages.unconfirmed,
				parser_errors: scenario.parserErrors,
			});
			expect(result.checkpoint).toMatchObject({
				likes_backfill_status: "in_progress",
				likes_backfill_cursor: scenario.expectedCursor,
			});
		});
	}

	test("uses extension for bookmarks when OAuth lacks bookmark.read", async () => {
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		const dispatcher = {
			dispatch: async (action: string, input: Record<string, unknown>) => {
				calls.push({ action, input });
				return {
					result: {
						responses: [
							{
								body: JSON.stringify({
									data: {
										bookmark_timeline_v2: {
											timeline: { instructions: [] },
										},
									},
								}),
							},
						],
					},
				};
			},
		};

		const connector = new XConnector();
		const res = await runSync(connector, {
			feedKey: "bookmarks",
			config: {},
			checkpoint: {},
			credentials: {
				provider: "twitter",
				accessToken: "token-without-bookmark-scope",
				scope: "users.read tweet.read offline.access",
			},
			entityIds: [],
			browser: dispatcher,
		});

		expect(calls).toHaveLength(1);
		expect(calls[0].input.url).toBe("https://x.com/i/bookmarks");
		expect(res.metadata.backend).toBe("extension-network");
	});

	test.each([
		{ feedKey: "my_tweets", config: { use_extension: true } },
		{ feedKey: "home_feed", config: {} },
	])("explains browser authentication for $feedKey without a browser grant", async ({
		feedKey,
		config,
	}) => {
		const commit = mock(async () => {});
		const originalFetch = globalThis.fetch;
		const fetch = mock(async () => new Response("unexpected", { status: 500 }));
		globalThis.fetch = fetch as typeof globalThis.fetch;
		try {
			await expect(
				runSync(new XConnector(), {
					feedKey,
					config,
					checkpoint: {},
					entityIds: [],
					commit,
					credentials: {
						provider: "twitter",
						accessToken: "oauth-token",
						scope: "users.read tweet.read",
					},
				}),
			).rejects.toThrow(
				"connection authenticated through your paired Chrome browser",
			);
			expect(commit).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("honors use_extension even when OAuth scopes are sufficient", async () => {
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		const dispatcher = {
			dispatch: async (action: string, input: Record<string, unknown>) => {
				calls.push({ action, input });
				return { result: { responses: [] } };
			},
		};

		const connector = new XConnector();
		await runSync(connector, {
			feedKey: "my_tweets",
			config: { use_extension: "true", account_handle: "testuser" },
			checkpoint: {},
			credentials: {
				provider: "twitter",
				accessToken: "token-with-full-scope",
				scope: "users.read tweet.read offline.access",
			},
			entityIds: [],
			browser: dispatcher,
		});

		expect(calls).toHaveLength(1);
		expect(calls[0].input.url).toBe("https://x.com/testuser");
	});

	test("captures profile posts from the UserOriginalsTimeline query", async () => {
		const profileResponse = {
			url: "https://x.com/i/api/graphql/synthetic-hash/UserOriginalsTimeline?variables=%7B%7D",
			body: JSON.stringify({
				data: {
					user: {
						result: {
							rest_id: "1000000001",
							core: { screen_name: "testuser" },
							timeline: {
								timeline: {
									instructions: [
										{
											entries: [
												{
													entryId: "tweet-700",
													content: {
														itemContent: {
															tweet_results: {
																result: tweetResult("700", "testuser", "my post"),
															},
														},
													},
												},
											],
										},
									],
								},
							},
						},
					},
				},
			}),
		};
		const dispatcher = {
			dispatch: async () => ({ result: { responses: [profileResponse] } }),
		};

		const result = await runSync(new XConnector(), {
			feedKey: "my_tweets",
			config: { use_extension: true, account_handle: "testuser" },
			checkpoint: {},
			credentials: {},
			entityIds: [],
			browser: dispatcher,
		});

		expect(result.events.map((event) => event.origin_id)).toEqual(["700"]);
	});

	test("uses extension for direct_messages when OAuth lacks dm.read", async () => {
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		const dispatcher = {
			dispatch: async (action: string, input: Record<string, unknown>) => {
				calls.push({ action, input });
				return { result: { responses: [] } };
			},
		};

		const connector = new XConnector();
		await runSync(connector, {
			feedKey: "direct_messages",
			config: {},
			checkpoint: {},
			credentials: {
				provider: "twitter",
				accessToken: "token-without-dm-scope",
				scope: "users.read tweet.read offline.access",
			},
			entityIds: [],
			browser: dispatcher,
		});

		expect(calls).toHaveLength(1);
		expect(calls[0].input.url).toBe("https://x.com/messages");
	});
});

const FOLLOWING_OWNER = "1000000001";

function followingUrl(cursor?: string, userId = FOLLOWING_OWNER): string {
	return `https://x.com/i/api/graphql/hash/Following?variables=${encodeURIComponent(
		JSON.stringify({
			userId,
			count: 20,
			includePromotedContent: false,
			withGrokTranslatedBio: false,
			...(cursor ? { cursor } : {}),
		}),
	)}`;
}

// Synthetic accounts in the live Following user shape: `core`, `profile_bio`
// and `verification`, with no `legacy` object.
const followedPerson = {
	__typename: "User",
	id: "VXNlcjoyMDAx",
	rest_id: "2001",
	is_blue_verified: false,
	profile_image_shape: "Circle",
	avatar: {
		image_url: "https://pbs.twimg.com/profile_images/2001/synthetic_normal.jpg",
	},
	core: {
		screen_name: "Synth_Person",
		name: "Synthetic Person",
		created_at: "Wed Jun 04 12:00:00 +0000 2014",
	},
	profile_bio: { description: "Writes about synthetic things" },
	verification: { verified: false },
};
const followedCompany = {
	__typename: "User",
	id: "VXNlcjoyMDAy",
	rest_id: "2002",
	is_blue_verified: true,
	profile_image_shape: "Square",
	core: {
		screen_name: "synthetic_co",
		name: "Synthetic Co",
		created_at: "Mon Jan 02 09:00:00 +0000 2012",
	},
	profile_bio: { description: "We make synthetic things" },
	verification: { verified: true, verified_type: "Business" },
};
const followedLater = {
	__typename: "User",
	rest_id: "2003",
	core: { screen_name: "synthetic_later", name: "Synthetic Later" },
};

function followingResponse(
	users: unknown[],
	bottomCursor?: string,
	{ unavailable = true } = {},
) {
	return {
		data: {
			user: {
				result: {
					__typename: "User",
					timeline: {
						timeline: {
							instructions: [
								{ type: "TimelineClearCache" },
								{ type: "TimelineTerminateTimeline", direction: "Top" },
								{ type: "TimelineTerminateTimeline", direction: "Bottom" },
								{
									type: "TimelineAddEntries",
									entries: [
										...users.map((result, index) => ({
											entryId: `user-${index}`,
											content: {
												itemContent: {
													itemType: "TimelineUser",
													user_results: { result },
												},
											},
										})),
										...(unavailable
											? [
													{
														entryId: "user-unavailable",
														content: {
															itemContent: {
																user_results: {
																	result: { __typename: "UserUnavailable" },
																},
															},
														},
													},
												]
											: []),
										...(bottomCursor
											? [
													{
														entryId: "cursor-bottom-0",
														content: {
															entryType: "TimelineTimelineCursor",
															cursorType: "Bottom",
															value: bottomCursor,
														},
													},
												]
											: []),
									],
								},
							],
						},
					},
				},
			},
		},
	};
}

/** A browser whose Following page loads `first` and answers cursor replays. */
function followingBrowser(
	first: { url: string; body: unknown },
	replies: Record<string, unknown>,
) {
	const replays: string[] = [];
	let pending: string | undefined;
	const dispatcher = {
		dispatch: async (action: string, input: Record<string, unknown>) => {
			if (action === "navigate") {
				return {
					tab_id: 42,
					result: {
						responses: [{ url: first.url, body: JSON.stringify(first.body) }],
					},
				};
			}
			if (action === "network_intercept_replay") {
				replays.push(String(input.url));
				pending = String(input.url);
				return { ok: true, status: 200 };
			}
			if (action === "network_intercept_drain") {
				const url = pending;
				pending = undefined;
				const cursor = url ? readGraphqlCursor(url) : undefined;
				const body = cursor ? replies[cursor] : undefined;
				return {
					result: {
						responses:
							url && body ? [{ url, body: JSON.stringify(body) }] : [],
					},
				};
			}
			return {};
		},
	};
	return { dispatcher, replays };
}

function syncFollowing(
	dispatcher: unknown,
	checkpoint: Record<string, unknown> = {},
	pages = 2,
) {
	return runSync(new XConnector(), {
		feedKey: "following",
		config: { account_handle: "testuser", pages_per_run: pages },
		checkpoint,
		credentials: {},
		entityIds: [],
		sessionState: { account_id: FOLLOWING_OWNER },
		browser: dispatcher,
	} as never);
}

describe("XConnector following feed", () => {
	test("emits each followed account, marks Verified Organizations, and checkpoints the walk", async () => {
		const { dispatcher, replays } = followingBrowser(
			{
				url: followingUrl(),
				body: followingResponse([followedPerson, followedCompany], "c1"),
			},
			{ c1: followingResponse([followedLater], "c2") },
		);
		const result = await syncFollowing(dispatcher);

		expect(replays).toEqual([followingUrl("c1")]);
		expect(result.events.map((event: any) => event.origin_id)).toEqual([
			`x_following_${FOLLOWING_OWNER}_2001`,
			`x_following_${FOLLOWING_OWNER}_2002`,
			`x_following_${FOLLOWING_OWNER}_2003`,
		]);
		const [person, company, later] = result.events as any[];
		expect(person).toMatchObject({
			origin_type: "followed_account",
			payload_text:
				"Follows @Synth_Person (Synthetic Person): Writes about synthetic things",
			author_name: "Synthetic Person",
			source_url: "https://x.com/Synth_Person",
			metadata: {
				followed_user_id: "2001",
				followed_handle: "synth_person",
				followed_name: "Synthetic Person",
				is_blue_verified: false,
				profile_image_shape: "Circle",
				followed_avatar_url:
					"https://pbs.twimg.com/profile_images/2001/synthetic_normal.jpg",
				is_organization: false,
				followed_by_id: FOLLOWING_OWNER,
				followed_by_handle: "testuser",
			},
		});
		expect(company.metadata).toMatchObject({
			followed_handle: "synthetic_co",
			followed_description: "We make synthetic things",
			verified_type: "Business",
			is_blue_verified: true,
			is_organization: true,
		});
		// No source follow time: the stable account creation time, never sync time.
		expect(company.occurred_at.toISOString()).toBe("2012-01-02T09:00:00.000Z");
		expect(later.metadata.is_organization).toBe(false);
		expect(later.metadata.timestamp_basis).toBe("platform_launch");
		expect(result.metadata).toMatchObject({
			collection_status: "in_progress",
			pages_requested: 1,
			pages_received: 1,
		});
		expect(result.checkpoint).toMatchObject({ following_cursor: "c2" });
	});

	test("resumes from the checkpointed cursor and restarts from the top after the end of the list", async () => {
		const { dispatcher, replays } = followingBrowser(
			{
				url: followingUrl(),
				body: followingResponse([followedPerson], "c1"),
			},
			// X keeps returning a bottom cursor on the empty page past the end.
			{ c2: followingResponse([], "c3", { unavailable: false }) },
		);
		const result = await syncFollowing(dispatcher, { following_cursor: "c2" });

		expect(replays).toEqual([followingUrl("c2")]);
		expect(result.events.map((event: any) => event.origin_id)).toEqual([
			`x_following_${FOLLOWING_OWNER}_2001`,
		]);
		expect(result.metadata.collection_status).toBe("complete");
		expect(result.checkpoint?.following_cursor).toBeUndefined();
		expect(result.checkpoint?.following_walk_completed_at).toBeDefined();
	});

	test("keeps walking past a page whose only account is unavailable", async () => {
		const { dispatcher, replays } = followingBrowser(
			{ url: followingUrl(), body: followingResponse([], "c1") },
			{ c1: followingResponse([followedPerson], "c2") },
		);
		const result = await syncFollowing(dispatcher);

		expect(replays).toEqual([followingUrl("c1")]);
		expect(result.events.map((event: any) => event.origin_id)).toEqual([
			`x_following_${FOLLOWING_OWNER}_2001`,
		]);
		expect(result.metadata.collection_status).toBe("in_progress");
		expect(result.checkpoint).toMatchObject({ following_cursor: "c2" });
	});

	test("gives an account without a creation time the same time on every walk", async () => {
		const undatedSnowflake = {
			__typename: "User",
			rest_id: "1500000000000000000",
			core: { screen_name: "synth_undated", name: "Synthetic Undated" },
		};
		const walk = async () => {
			const { dispatcher } = followingBrowser(
				{
					url: followingUrl(),
					body: followingResponse([followedLater, undatedSnowflake]),
				},
				{},
			);
			return (await syncFollowing(dispatcher)).events as any[];
		};
		const first = await walk();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const second = await walk();

		expect(second.map((event) => event.occurred_at.toISOString())).toEqual(
			first.map((event) => event.occurred_at.toISOString()),
		);
		expect(
			first.map((event) => [
				event.metadata.timestamp_basis,
				event.occurred_at.toISOString(),
			]),
		).toEqual([
			["platform_launch", "2006-03-21T00:00:00.000Z"],
			["user_id_snowflake", "2022-03-05T06:47:23.309Z"],
		]);
	});

	test("refuses a Following list that is not the connected account's", async () => {
		const { dispatcher } = followingBrowser(
			{
				url: followingUrl(undefined, "9999"),
				body: followingResponse([followedPerson]),
			},
			{},
		);
		await expect(syncFollowing(dispatcher)).rejects.toThrow(
			"not the connected account's list",
		);
	});
});

describe("finalizeDmSyncResult", () => {
	test("emits dm_message events with participant metadata", () => {
		const res = finalizeDmSyncResult(
			[
				{
					id: "9001",
					text: "hey there",
					senderId: "111",
					senderHandle: "alice",
					conversationId: "111-222",
					isGroup: false,
					fromMe: false,
					participantId: "111",
					participantHandle: "alice",
					participantName: "Alice",
					publishedAt: new Date("2025-06-01T00:00:00Z"),
				},
			],
			{},
			{ backend: "oauth_api" },
		);
		expect(res.events).toHaveLength(1);
		expect(res.events[0].origin_type).toBe("dm_message");
		expect(res.events[0].metadata).toMatchObject({
			participant_id: "111",
			participant_handle: "alice",
			from_me: false,
			is_group: false,
		});
		expect(res.checkpoint.last_dm_event_id).toBe("9001");
	});
});

/** One home timeline entry as x.com/home's GraphQL response carries it. */
function homeEntry(
	result: Record<string, unknown>,
	entryId = `tweet-${result.rest_id}`,
) {
	return {
		entryId,
		content: { itemContent: { tweet_results: { result } } },
	};
}

/** Dispatcher whose x.com/home page loads one captured timeline response. */
function homeTimelineBrowser(
	entries: unknown[],
	timelineKey: "home" | "home_timeline" = "home",
	instructions: unknown[] = [{ entries }],
) {
	const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
	return {
		calls,
		dispatch: async (action: string, input: Record<string, unknown>) => {
			calls.push({ action, input });
			return {
				tab_id: 1,
				result: {
					responses: [
						{
							url: "https://x.com/i/api/graphql/synthetic-hash/HomeLatestTimeline?variables=%7B%7D",
							body: JSON.stringify({
								data: {
										[timelineKey]: {
										home_timeline_urt: { instructions },
									},
								},
							}),
						},
					],
				},
			};
		},
	};
}

function syncHomeFeed(
	browser: { dispatch: unknown },
	config: Record<string, unknown> = {},
) {
	return runSync(new XConnector(), {
		feedKey: "home_feed",
		config,
		checkpoint: {},
		browser,
	});
}

const HOME_AUTHOR = {
	core: {
		user_results: {
			result: {
				rest_id: "9001",
				core: { screen_name: "alice", name: "Alice Example" },
				avatar: {
					image_url: "https://pbs.twimg.com/profile_images/1/synthetic.jpg",
				},
			},
		},
	},
};

describe("XConnector home_feed", () => {
	test("declares a home_feed feed with no required search fields", () => {
		const def = new XConnector().definition;
		expect(def.feeds.home_feed).toBeDefined();
		expect(def.feeds.home_feed.configSchema.required).toBeUndefined();
	});

	test("home_feed creates timeline authors only when create_authors is on", () => {
		const feeds = new XConnector().definition.feeds;
		expect(feeds.home_feed.configSchema.properties.create_authors).toMatchObject(
			{ type: "boolean", default: false },
		);
		const [author] = feeds.home_feed.eventKinds.tweet.attributions;
		expect(author).toMatchObject({
			role: "authored_by",
			autoCreate: true,
			target: {
				entityType: "person",
				createWhen: { path: "metadata.create_authors", equals: true },
			},
		});
		expect(
			feeds.home_feed.eventKinds.tweet.metadataSchema.properties.create_authors,
		).toMatchObject({ type: "boolean" });
		// Every other tweet-like feed keeps link-only authors.
		for (const [feed, kind] of [
			["tweets", "tweet"],
			["tweets", "reply"],
			["my_tweets", "tweet"],
			["bookmarks", "bookmark"],
		] as const) {
			const [rule] = feeds[feed].eventKinds[kind].attributions;
			expect(rule.autoCreate).toBe(false);
			expect(rule.target.createWhen).toBeUndefined();
		}
	});

	test("home_feed no longer offers unattended user-tab mutation", () => {
		const props = new XConnector().definition.feeds.home_feed.configSchema
			.properties as Record<string, { type?: string }>;
		expect(props.use_existing_tab).toBeUndefined();
	});

	test("reads posts from a home timeline larger than the default capture limit", async () => {
		const browser = homeTimelineBrowser([
			homeEntry({
				...tweetResult("111", "alice", "a home timeline post"),
				...HOME_AUTHOR,
				padding: "x".repeat(1150000),
			}),
		]);

		const res = await syncHomeFeed(browser);
		expect(res.events.map((event) => event.origin_id)).toEqual(["111"]);
	});

	test("reads counts, author and media from the page's own timeline response", async () => {
		const browser = homeTimelineBrowser([
			homeEntry({
				...tweetResult("111", "alice", "a post with a photo https://t.co/pic", {
					display_text_range: [0, 19],
					favorite_count: 1234,
					retweet_count: 56,
					reply_count: 7,
					quote_count: 3,
					extended_entities: {
						media: [
							{
								type: "photo",
								media_url_https: "https://pbs.twimg.com/media/synthetic.jpg",
							},
						],
					},
				}),
				...HOME_AUTHOR,
			}),
		]);
		const res = await syncHomeFeed(browser);

		expect(browser.calls).toHaveLength(1);
		expect(browser.calls[0].input.url).toBe("https://x.com/home");
		expect(res.events).toHaveLength(1);
		expect(res.events[0]).toMatchObject({
			origin_id: "111",
			origin_type: "tweet",
			payload_text: "a post with a photo",
			author_name: "@alice",
			attachments: [
				{ kind: "image", url: "https://pbs.twimg.com/media/synthetic.jpg" },
			],
			metadata: {
				upvotes: 1234,
				retweet_count: 56,
				reply_count: 7,
				quote_count: 3,
				author_name: "Alice Example",
				author_avatar_url:
					"https://pbs.twimg.com/profile_images/1/synthetic.jpg",
				create_authors: false,
			},
		});
	});

	for (const timelineKey of ["home", "home_timeline"] as const) {
		test(`reads phone posts and conversations from data.${timelineKey}`, async () => {
			const browser = homeTimelineBrowser(
				[
					{
						entry_id: "tweet-111",
						content: {
							content: {
								tweet_results: {
									result: {
										__typename: "Tweet",
										rest_id: "111",
										...HOME_AUTHOR,
										legacy: { conversation_id_str: "100", lang: "en" },
										counts: {
											favorite_count: 1234,
											retweet_count: 56,
											reply_count: 7,
											quote_count: 3,
										},
										details: {
											full_text:
												"a phone post https://t.co/abc https://t.co/pic",
											display_text_range: [0, 46],
											created_at_ms: Date.UTC(2025, 5, 4, 12),
										},
										url_entities: [
											{
												url: "https://t.co/abc",
												expanded_url: "https://example.com/a",
											},
										],
										media_entities2: [
											{
												indices: [30, 46],
												type: "photo",
												media_url_https:
													"https://pbs.twimg.com/media/synthetic.jpg",
											},
										],
										quoted_tweet_results: {
											result: { __typename: "Tweet", rest_id: "50" },
										},
									},
								},
							},
						},
					},
					{
						entry_id: "home-conversation-112",
						content: {
							items: [
								{
									entry_id: "tweet-112",
									item: {
										content: {
											tweet_results: {
												result: {
													__typename: "Tweet",
													rest_id: "112",
													...HOME_AUTHOR,
													legacy: { conversation_id_str: "112" },
													details: {
														full_text: "conversation root",
														created_at_ms: Date.UTC(2025, 5, 4, 12),
													},
												},
											},
										},
									},
								},
								{
									entry_id: "tweet-113",
									item: {
										content: {
											tweet_results: {
												result: {
													__typename: "Tweet",
													rest_id: "113",
													...HOME_AUTHOR,
													legacy: { conversation_id_str: "112" },
													details: {
														full_text: "conversation reply",
														created_at_ms: Date.UTC(2025, 5, 4, 12),
													},
													reply_to_results: { rest_id: "112" },
												},
											},
										},
									},
								},
							],
						},
					},
					{
						entry_id: "promoted-tweet-114",
						content: {
							content: {
								tweet_results: {
									result: tweetResult("114", "brand", "a promoted post"),
								},
							},
						},
					},
				],
				timelineKey,
			);
			const res = await syncHomeFeed(browser);

			expect(res.events).toHaveLength(3);
			expect(res.events[0]).toMatchObject({
				origin_id: "111",
				payload_text: "a phone post https://example.com/a",
				occurred_at: new Date("2025-06-04T12:00:00.000Z"),
				attachments: [
					{ kind: "image", url: "https://pbs.twimg.com/media/synthetic.jpg" },
				],
				metadata: {
					upvotes: 1234,
					retweet_count: 56,
					reply_count: 7,
					quote_count: 3,
					is_quote: true,
					quoted_tweet_id: "50",
					conversation_id: "100",
				},
			});
			expect(res.events.slice(1)).toMatchObject([
				{ origin_id: "112", payload_text: "conversation root" },
				{
					origin_id: "113",
					origin_parent_id: "112",
					payload_text: "conversation reply",
					metadata: { is_reply: true, conversation_id: "112" },
				},
			]);
		});
	}

	for (const timelineKey of ["home", "home_timeline"] as const) {
		test(`reads added module items, pinned and replacement entries from data.${timelineKey}`, async () => {
			const phoneEntry = (id: string, replyTo?: string) => {
				const result = {
					__typename: "Tweet",
					rest_id: id,
					...HOME_AUTHOR,
					legacy: { conversation_id_str: replyTo ?? id },
					details: {
						full_text: `phone post ${id}`,
						created_at_ms: Date.UTC(2025, 5, 4, 12),
					},
					...(replyTo ? { reply_to_results: { rest_id: replyTo } } : {}),
				};
				return {
					entry_id: `tweet-${id}`,
					content: { content: { tweet_results: { result } } },
				};
			};
			const moduleItem = (id: string) => {
				const entry = phoneEntry(id, "110");
				return { entry_id: entry.entry_id, item: entry.content };
			};
			const res = await syncHomeFeed(
				homeTimelineBrowser([], timelineKey, [
					{ __typename: "TimelineShowAlert" },
					{
						__typename: "TimelineAddToModule",
						module_entry_id: "home-conversation-110",
						module_items: [moduleItem("111"), moduleItem("112")],
					},
					{
						__typename: "TimelineAddToModule",
						moduleItems: [moduleItem("113")],
					},
					{ __typename: "TimelinePinEntry", entry: phoneEntry("114") },
					{
						__typename: "TimelineReplaceEntry",
						entry_id_to_replace: "tweet-115",
						entry: phoneEntry("115"),
					},
					{
						__typename: "TimelinePinEntry",
						entry: {
							...phoneEntry("116"),
							entry_id: "promoted-tweet-116",
						},
					},
				]),
			);
			expect(res.events).toMatchObject([
				...(["111", "112", "113"] as const).map((id) => ({
					origin_id: id,
					origin_parent_id: "110",
					payload_text: `phone post ${id}`,
					metadata: { is_reply: true, conversation_id: "110" },
				})),
				{ origin_id: "114", payload_text: "phone post 114" },
				{ origin_id: "115", payload_text: "phone post 115" },
			]);
		});
	}

	test("keeps the replacement when X updates an entry in the same response", async () => {
		const res = await syncHomeFeed(
			homeTimelineBrowser([], "home", [
				{
					entries: [
						homeEntry(tweetResult("111", "alice", "text before the edit")),
						homeEntry(tweetResult("112", "bob", "an untouched post")),
					],
				},
				{
					type: "TimelineReplaceEntry",
					entry_id_to_replace: "tweet-111",
					entry: homeEntry(tweetResult("111", "alice", "text after the edit")),
				},
			]),
		);
		expect(res.events.map((event: any) => event.payload_text)).toEqual([
			"text after the edit",
			"an untouched post",
		]);
	});

	test("normalizes phone repost references for shared parsing and home origins", async () => {
		const original = {
			__typename: "Tweet",
			rest_id: "50",
			...HOME_AUTHOR,
			legacy: { conversation_id_str: "50" },
			details: {
				full_text: "the original phone post in full",
				created_at_ms: Date.UTC(2025, 5, 4, 12),
			},
		};
		const repost = {
			__typename: "Tweet",
			rest_id: "111",
			core: {
				user_results: {
					result: { rest_id: "9002", core: { screen_name: "bob" } },
				},
			},
			legacy: {
				retweeted_status_results: {
					result: { __typename: "TweetWithVisibilityResults", tweet: original },
				},
			},
			details: {
				full_text: "RT @alice: the original phone po…",
				created_at_ms: Date.UTC(2025, 5, 4, 12),
			},
		};
		const entry = homeEntry(repost);
		for (const instructions of [
			[{ entries: [entry] }],
			[
				{
					moduleItems: [
						{ item: { content: { tweet_results: { result: repost } } } },
					],
				},
			],
		]) {
			expect(extractTweetsFromInstructions(instructions)).toMatchObject([
				{ id: "111", username: "bob", isRetweet: true, repostedTweetId: "50" },
			]);
		}
		const res = await syncHomeFeed(homeTimelineBrowser([entry]));
		expect(res.events).toHaveLength(1);
		expect(res.events[0]).toMatchObject({
			origin_id: "50",
			payload_text: "the original phone post in full",
			author_name: "@alice",
			metadata: { author_id: "9001", conversation_id: "50" },
		});
	});

	test("omits a count X did not send and keeps a real zero", async () => {
		const res = await syncHomeFeed(
			homeTimelineBrowser([
				homeEntry(
					tweetResult("111", "alice", "a post with no like count", {
						favorite_count: undefined,
						reply_count: 0,
					}),
				),
			]),
		);
		const [event] = res.events;
		expect(event.metadata).toMatchObject({ reply_count: 0, retweet_count: 1 });
		expect(event.metadata).not.toHaveProperty("upvotes");
		expect(event.metadata).not.toHaveProperty("score");
		expect(event).not.toHaveProperty("score");
	});

	test("shows the text X displays: links expanded, mentions and entities resolved", async () => {
		const reply = tweetResult(
			"111",
			"alice",
			"@bob 🎉 cats &amp; dogs https://t.co/abc https://t.co/pic",
			{
				display_text_range: [5, 56],
				in_reply_to_status_id_str: "100",
				entities: {
					media: [{ indices: [40, 56], type: "photo" }],
					urls: [
						{ url: "https://t.co/abc", expanded_url: "https://example.com/a" },
					],
				},
			},
		);
		const long = {
			...tweetResult("112", "alice", "the start of a long post…"),
			note_tweet: {
				note_tweet_results: {
					result: {
						text: "the start of a long post and its end https://t.co/xyz",
						entity_set: {
							urls: [
								{
									url: "https://t.co/xyz",
									expanded_url: "https://example.com/b",
								},
							],
						},
					},
				},
			},
		};
		const res = await syncHomeFeed(
			homeTimelineBrowser([homeEntry(reply), homeEntry(long)]),
		);
		expect(res.events.map((event: any) => event.payload_text)).toEqual([
			"🎉 cats & dogs https://example.com/a",
			"the start of a long post and its end https://example.com/b",
		]);
		// The feed declares one event kind, so a reply stays a tweet.
		expect(res.events[0]).toMatchObject({
			origin_type: "tweet",
			origin_parent_id: "100",
			metadata: { is_reply: true },
		});
	});

	test("keeps a repost as the original post and drops ads and empty posts", async () => {
		const original = {
			...tweetResult("50", "alice", "the original post in full"),
			...HOME_AUTHOR,
		};
		const res = await syncHomeFeed(
			homeTimelineBrowser([
				homeEntry(
					tweetResult("111", "bob", "RT @alice: the original po…", {
						retweeted_status_result: { result: original },
					}),
				),
				homeEntry(
					tweetResult("222", "ad", "buy this thing now"),
					"promoted-tweet-222",
				),
				homeEntry(
					tweetResult("333", "carol", "https://t.co/pic", {
						display_text_range: [0, 0],
					}),
				),
				...["", "hey"].flatMap((caption, i) =>
					[true, false].map((hasDisplayRange, j) => {
						const prefix = caption ? `${caption} ` : "";
						const text = `${prefix}https://t.co/pic`;
						return homeEntry({
							rest_id: String(400 + i * 2 + j),
							...HOME_AUTHOR,
							details: {
								full_text: text,
								created_at_ms: Date.UTC(2025, 5, 4, 12),
								...(hasDisplayRange
									? { display_text_range: [0, text.length] }
									: {}),
							},
							media_entities2: [
								{
									indices: [prefix.length, text.length],
									type: "photo",
									media_url_https:
										"https://pbs.twimg.com/media/synthetic.jpg",
								},
							],
						});
					}),
				),
			]),
		);
		expect(res.events).toHaveLength(1);
		expect(res.events[0]).toMatchObject({
			origin_id: "50",
			payload_text: "the original post in full",
			author_name: "@alice",
		});
	});

	test("create_authors is stamped on every post when turned on", async () => {
		const res = await syncHomeFeed(
			homeTimelineBrowser([
				homeEntry(tweetResult("111", "alice", "first synthetic post")),
				homeEntry(tweetResult("222", "bob", "second synthetic post")),
			]),
			{ create_authors: true },
		);
		expect(
			res.events.map((event: any) => event.metadata.create_authors),
		).toEqual([true, true]);
	});

	test("the scroll budget bounds how many posts a run keeps", async () => {
		const entries = Array.from({ length: 34 }, (_, i) =>
			homeEntry(tweetResult(String(500 + i), "alice", `synthetic post ${i}`)),
		);
		const fixed = await syncHomeFeed(homeTimelineBrowser(entries), {
			max_scrolls: 7,
		});
		expect(fixed.events.map((event: any) => event.origin_id)).toEqual(
			entries.slice(0, 7).map((entry) => entry.entryId.replace("tweet-", "")),
		);

		const realRandom = Math.random;
		// Mid-range pick: min + floor(0.5 * (max - min + 1)) = 8 + floor(2.5) = 10
		Math.random = () => 0.5;
		try {
			const ranged = await syncHomeFeed(homeTimelineBrowser(entries), {
				min_scrolls: 8,
				max_scrolls: 12,
			});
			expect(ranged.events).toHaveLength(10);
		} finally {
			Math.random = realRandom;
		}
	});

	test("fails when the page sent no timeline instead of reporting an empty one", async () => {
		await expect(
			syncHomeFeed({ dispatch: async () => ({ result: { responses: [] } }) }),
		).rejects.toThrow(/home timeline/i);
	});
});

// ── prepare_reply ───────────────────────────────────────────────
//
// X ignores ?text= on every intent/compose URL, so filling the reply box is the
// only handoff that exists. These tests pin the two properties that matter: the
// draft lands verbatim, and nothing ever submits it.

const POST_ID = "2083959735481716957";
const blocks = (text: string) =>
	`<div data-contents="true">${text
		.split("\n")
		.map((line) => `<div data-block="true"><span>${line || "<br>"}</span></div>`)
		.join("")}</div>`;
const emptyBox = blocks("");
/** X's reply composer: the text box, attachments beside it, then Reply. */
const composerHtml = (box = emptyBox, media = "", button = "tweetButtonInline") =>
	`<div><div><div data-testid="tweetTextarea_0" contenteditable="true" tabindex="0">${box}</div></div>${media}<button data-testid="${button}" aria-disabled="true">Reply</button></div>`;

/**
 * An X post behind a page activation, opened from the side panel: evaluate runs
 * in it, and pasting fills the box with a block per line, as X's editor does.
 */
function postPage(
	html = composerHtml(),
	{
		path = `/someone/status/${POST_ID}`,
		currentUrl = `https://x.com${path}`,
		accepts = (text: string) => text,
		allowsReply = true,
	} = {},
) {
	const dom = new JSDOM(html, {
		url: `https://x.com${path}`,
		runScripts: "outside-only",
	});
	const { window } = dom;
	const { document } = window;
	const pastes: string[] = [];
	const clicks: string[] = [];
	const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
	window.HTMLElement.prototype.scrollIntoView = () => {};
	let now = 0;
	const timers: Array<{ at: number; run: () => void }> = [];
	window.performance.now = () => now;
	window.setTimeout = ((fn: () => void, ms: number) => {
		now += ms;
		for (const timer of timers.splice(0)) {
			if (timer.at <= now) timer.run();
			else timers.push(timer);
		}
		queueMicrotask(fn);
		return 1;
	}) as any;
	window.eval(`
		globalThis.DataTransfer = class { setData(_, v) { this.v = v } getData() { return this.v } };
		globalThis.ClipboardEvent = class extends Event {
			constructor(type, init) { super(type, init); this.clipboardData = init.clipboardData }
		};`);
	document.addEventListener("click", (event: Event) =>
		clicks.push((event.target as HTMLElement).textContent ?? ""),
	);
	document.addEventListener("paste", (event: any) => {
		const text = event.clipboardData.getData("text/plain");
		pastes.push(text);
		event.target.innerHTML = blocks(accepts(text));
		if (allowsReply)
			document.querySelector("button")!.removeAttribute("aria-disabled");
	});
	const browser = {
		dispatch: async (action: string, input: Record<string, unknown>) => {
			calls.push({ action, input });
			if (action === "navigate") return { tab_id: 42, current_url: currentUrl };
			if (action !== "evaluate") throw new Error(`unexpected ${action}`);
			return { value: await window.eval(String(input.expression)) };
		},
	};
	return {
		document,
		browser,
		calls,
		pastes,
		clicks,
		box: () => document.querySelector('[data-testid="tweetTextarea_0"]')!,
		/** Change the page once `ms` have passed. */
		after: (ms: number, run: () => void) => timers.push({ at: ms, run }),
	};
}

test("the browser bundle stops when X navigates while restoring a reply", async () => {
	const page = postPage();
	const { document } = page;
	const draft = {
		connector_key: "x", operation_key: "prepare_reply",
		url: document.URL, reply: "Reply", input: { tweet_url: document.URL, body: "Reply" },
	};
	try {
		page.after(100, () => document.defaultView!.history.replaceState({}, "", "/home"));
		await expect(stageInPage(document, draft)).rejects.toThrow();
		expect(page.pastes).toEqual([]);
		document.defaultView!.history.replaceState({}, "", draft.url);
		await stageInPage(document, draft);
		expect(page.box().textContent).toBe("Reply");
		expect(page.clicks).toEqual([]);
	} finally {
		document.defaultView!.close();
	}
});

/** X on a phone: no box under the post, and its reply icon opens a screen of its own. */
function phonePage(limited = false) {
	const page = postPage(
		`<article><a href="/other/status/1"><time>earlier</time></a><a href="/someone/status/${POST_ID}">a link to the post</a>
			<div role="link"><a role="link" href="/someone/status/${POST_ID}"><time>quoted</time></a></div><button data-testid="reply">Reply to earlier</button></article>
		<article><a role="link" href="/someone/status/${POST_ID}"><time>now</time></a><button data-testid="reply" ${limited ? 'aria-disabled="true"' : ""}>Open reply</button></article>`,
	);
	const { document } = page;
	const window = document.defaultView!;
	for (const button of document.querySelectorAll('[data-testid="reply"]'))
		button.addEventListener("click", () => {
			window.history.pushState({}, "", "/compose/post");
			const screen = document.createElement("main");
			screen.innerHTML = `<button data-testid="tweetButton">Reply</button><textarea data-testid="tweetTextarea_0"></textarea>`;
			document.body.append(screen);
		});
	document.execCommand = (_command, _ui, text) => {
		(document.activeElement as HTMLTextAreaElement).value += text;
		return true;
	};
	const reply = "First line\n\nSecond paragraph";
	return {
		...page,
		window,
		draft: {
			connector_key: "x", operation_key: "prepare_reply",
			url: document.URL, reply, input: { tweet_url: document.URL, body: reply },
		},
	};
}

test("the browser bundle opens and fills the reply screen X shows on a phone", async () => {
	const { document, window, draft, clicks } = phonePage();
	try {
		await stageInPage(document, draft);
		expect(document.querySelector("textarea")!.value).toBe(draft.reply);
		// Only the icon of this very post, and never the button that sends.
		expect(clicks).toEqual(["Open reply"]);
	} finally {
		window.close();
	}
});

test("the browser bundle keeps what the user had written on X's phone reply screen", async () => {
	const { document, window, draft } = phonePage();
	document.addEventListener("click", () => {
		document.querySelector("textarea")!.value = "my own words";
	});
	try {
		await expect(stageInPage(document, draft)).rejects.toThrow(/already contains a draft/);
		expect(document.querySelector("textarea")!.value).toBe("my own words");
	} finally {
		window.close();
	}
});

test("the browser bundle does not press a reply icon X has turned off", async () => {
	const { document, window, draft, clicks } = phonePage(true);
	try {
		await expect(stageInPage(document, draft)).rejects.toThrow(/may be limited/);
		expect(clicks).toEqual([]);
	} finally {
		window.close();
	}
});

const stageReply = (
	browser: { dispatch: (action: string, input: Record<string, unknown>) => Promise<any> },
	body = "hi",
	extra: Record<string, unknown> = { banner: false },
) => prepareXReply(browser, { tweetUrl: POST_ID, body, ...extra });

describe("normalizeXPostUrl", () => {
	test("accepts a bare numeric tweet id (the origin_id on X events)", () => {
		expect(normalizeXPostUrl("2083959735481716957")).toBe(
			"https://x.com/i/web/status/2083959735481716957",
		);
	});

	test("preserves the handle from a canonical permalink", () => {
		expect(
			normalizeXPostUrl("https://x.com/boristane/status/2083959735481716957"),
		).toBe("https://x.com/boristane/status/2083959735481716957");
	});

	test("rewrites twitter.com to x.com", () => {
		expect(
			normalizeXPostUrl("https://twitter.com/paulg/status/2083929305630089297"),
		).toBe("https://x.com/paulg/status/2083929305630089297");
	});

	test("rejects a non-status URL rather than navigating somewhere arbitrary", () => {
		expect(normalizeXPostUrl("https://x.com/home")).toBeNull();
		expect(normalizeXPostUrl("https://evil.example/status/123456")).toBeNull();
		expect(normalizeXPostUrl("")).toBeNull();
	});
});

describe("assertXPageOpen", () => {
	const thrownBy = (url: string): Error & { code?: string } => {
		try {
			assertXPageOpen(url);
		} catch (error) {
			return error as Error & { code?: string };
		}
		throw new Error(`assertXPageOpen accepted ${url}`);
	};

	test("rejects the pages X sends a signed-out session to as a sign-in", () => {
		for (const url of [
			"https://x.com/login",
			"https://x.com/i/flow/login",
			"https://x.com/i/flow/login?redirect_after_login=%2Fhome",
			"https://x.com/i/flow/signup",
		]) {
			const error = thrownBy(url);
			expect(error.message).toMatch(/Not logged into X/);
			// Connector health sends the "needs sign-in" notice on this code.
			expect(error.code).toBe("AUTH_MISSING");
		}
	});

	test("names X's account check separately from a sign-out", () => {
		const error = thrownBy("https://x.com/account/access");
		expect(error.message).toMatch(/x\.com\/account\/access/);
		expect(error.message).not.toMatch(/Not logged into X/);
		// The account is still signed in, so it must not draw a sign-in notice.
		expect(error.code).toBeUndefined();
	});

	// @LoginRadius is a real account. A substring test reads its permalink as an
	// auth wall and kills the run on a signed-in page.
	test("does not mistake a handle that starts with 'login' for the login page", () => {
		for (const url of [
			"https://x.com/LoginRadius/status/2083959735481716957",
			"https://x.com/LoginRadius",
			"https://x.com/i/web/status/2083959735481716957",
			undefined,
		]) {
			expect(assertXPageOpen(url)).toBe(true);
		}
	});
});

describe("prepare_reply action contract", () => {
	test("classifies staging a reply as a write for org policy", () => {
		const action = new XConnector().definition.actions.prepare_reply;
		expect(action.kind).toBe("write");
	});
});

describe("prepareXReply", () => {
	const draft = "First line, with a link https://example.com\n\nSecond paragraph";

	test.each(["tweetButtonInline", "tweetButton"])(
		"fills the empty reply box line for line and never submits (%s)",
		async (button) => {
			const { browser, box, clicks, pastes } = postPage(composerHtml(emptyBox, "", button));
			const result = await stageReply(browser, draft);
			expect(result).toMatchObject({
				prepared: true,
				submitted: false,
				submit_blocked: false,
				staged_text: draft,
				tweet_url: `https://x.com/i/web/status/${POST_ID}`,
			});
			// Opening the same draft again must not paste it twice.
			expect((await stageReply(browser, draft)).prepared).toBe(true);
			expect(pastes).toEqual([draft]);
			expect(box().querySelectorAll("[data-block]")).toHaveLength(3);
			expect(clicks).toEqual([]);
		},
	);

	test("waits for a reply box that loads late", async () => {
		const { browser, document, after } = postPage("<main></main>");
		after(9000, () => {
			document.querySelector("main")!.innerHTML = composerHtml();
		});
		expect((await stageReply(browser)).staged_text).toBe("hi");
	});

	// Never overwrite or append to what the user (or an earlier run) left in X,
	// and never guess between two boxes. X keeps attached media beside the text
	// box, so a photo-only draft leaves the box itself empty.
	test.each([
		{ name: "text", html: composerHtml(blocks("my own half-written reply")), error: /already contains a draft/ },
		{ name: "an embedded image", html: composerHtml('<img src="https://example.com/a.jpg" alt="">'), error: /already contains a draft/ },
		{
			name: "attached media",
			html: composerHtml(emptyBox, '<div data-testid="attachments"></div>'),
			error: /already contains a draft/,
		},
		{ name: "a second composer", html: composerHtml() + composerHtml(), error: /Another composer is open/ },
		{ name: "no Reply button", html: composerHtml(emptyBox, "", "other"), error: /There is no reply box/ },
	])("leaves the page alone when it holds $name", async ({ html, error }) => {
		const { browser, document, pastes } = postPage(html);
		const before = document.body.innerHTML;
		const failure: Error = await stageReply(browser).then(
			() => expect.unreachable(),
			(thrown) => thrown,
		);
		expect(failure.message).toMatch(error);
		// Run errors are kept: the user's own draft must not be copied into one.
		expect(failure.message).not.toContain("half-written");
		expect(pastes).toEqual([]);
		expect(document.body.innerHTML).toStartWith(before);
	});

	test("refuses a draft X restores when the box takes focus", async () => {
		const { browser, box, pastes } = postPage();
		box().addEventListener("focus", () => {
			box().innerHTML = blocks("restored draft");
		});
		await expect(stageReply(browser)).rejects.toThrow(/already contains a draft/);
		expect(pastes).toEqual([]);
		expect(box().textContent).toBe("restored draft");
	});

	test("refuses when the tab shows a different post by then", async () => {
		const { browser, pastes } = postPage(composerHtml(), {
			path: "/someone/status/2083959735481716000",
		});
		await expect(stageReply(browser)).rejects.toThrow(/moved to another page/);
		expect(pastes).toEqual([]);
	});

	// X normalizes the composer content, so an NFD draft reads back as NFC. That
	// is the same text, not a staging failure.
	test("accepts a draft that X re-composes to NFC", async () => {
		const { browser } = postPage(composerHtml(), {
			accepts: (text) => text.normalize("NFC"),
		});
		const result = await stageReply(browser, "cafe\u0301 chess \u1E9B\u0323");
		expect(result.prepared).toBe(true);
	});

	test("fails loudly when X keeps only part of the draft", async () => {
		const { browser } = postPage(composerHtml(), {
			accepts: (text) => text.slice(0, 9),
		});
		await expect(
			stageReply(browser, "half a draft that got truncated"),
		).rejects.toThrow(/does not match the draft/);
	});

	// X counts a URL as 23 characters however long it really is. A code-unit cap
	// here would refuse drafts X accepts, so X's own Reply button decides.
	test("leaves the length rule to X", async () => {
		const long = `worth a read https://example.com/${"path/".repeat(60)}`;
		expect((await stageReply(postPage().browser, long)).submit_blocked).toBe(false);

		const refused = await stageReply(
			postPage(composerHtml(), { allowsReply: false }).browser,
			"a draft X will not accept as written",
		);
		// Still staged: the human is looking at the tab and can trim it there.
		expect(refused).toMatchObject({ prepared: true, submit_blocked: true });
		expect(refused.message).toMatch(/Reply disabled/);
	});

	test("still rejects an empty body without touching the browser", async () => {
		const { browser, calls } = postPage();
		await expect(stageReply(browser, "   ")).rejects.toThrow(/must be non-empty/);
		expect(calls).toHaveLength(0);
	});

	test("reports the auth wall instead of filling a logged-out page", async () => {
		const { browser, pastes } = postPage(composerHtml(), {
			currentUrl: "https://x.com/i/flow/login",
		});
		await expect(
			new XConnector().execute({
				actionKey: "prepare_reply",
				input: { tweet_id: POST_ID, body: "hi" },
				credentials: null,
				config: {},
				browser,
			}),
		).rejects.toMatchObject({
			message: expect.stringMatching(/Not logged into X/),
			code: "AUTH_MISSING",
		});
		expect(pastes).toEqual([]);
	});

	test("requires the exact user-opened page instead of selecting a browser", async () => {
		const { browser, calls } = postPage();
		await stageReply(browser);
		const navigate = calls.find((call) => call.action === "navigate");
		expect(navigate?.input.require_page_activation).toBe(true);
		expect(navigate?.input).not.toHaveProperty("open_in_new_tab");
		expect(navigate?.input).not.toHaveProperty("target_browser_connection_id");
	});
});

// A draft with no reason attached is just text in a box — the "why" is most of
// what you need to accept, edit or bin it. linkedin.prepare_comment already
// injects this banner; X did not.
describe("prepare_reply handoff banner", () => {
	test("injects the reason above the composer", async () => {
		const { browser: dispatcher, calls } = postPage();

		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body: "a draft",
			reason:
				"he is asking exactly the question your event-sourcing post answers",
		});

		const banner = calls.find(
			(c) =>
				c.action === "evaluate" &&
				String(c.input.expression).includes("lobu-handoff-banner"),
		);
		expect(banner).toBeDefined();
		expect(String(banner?.input.expression)).toContain(
			"event-sourcing post answers",
		);
		expect(result.reason_preview).toContain("event-sourcing");
	});

	test("banner:false suppresses injection entirely", async () => {
		const { browser: dispatcher, calls } = postPage();

		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body: "a draft",
			reason: "some reason",
			banner: false,
		});

		expect(
			calls.some((c) =>
				String(c.input.expression ?? "").includes("lobu-handoff-banner"),
			),
		).toBe(false);
		expect(result.banner_shown).toBe(false);
	});

	test("a failed banner never fails the staged draft", async () => {
		const { browser: dispatcher } = postPage();
		const inner = dispatcher.dispatch;
		dispatcher.dispatch = async (
			action: string,
			input: Record<string, unknown>,
		) => {
			if (
				action === "evaluate" &&
				String(input.expression).includes("lobu-handoff-banner")
			) {
				throw new Error("X re-rendered the composer");
			}
			return inner(action, input);
		};

		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body: "a draft",
			reason: "some reason",
		});

		expect(result.prepared).toBe(true);
		expect(result.banner_shown).toBe(false);
	});

	test("truncates a long reason so the banner cannot swallow the page", () => {
		const long = "x".repeat(400);
		const out = truncateHandoffReason(long);
		expect(out).toHaveLength(120);
		expect(out.endsWith("…")).toBe(true);
		expect(truncateHandoffReason("   ")).toBeUndefined();
		expect(truncateHandoffReason(null)).toBeUndefined();
	});

	test("escapes the reason as a JS literal — an apostrophe must not break the script", () => {
		const expr = buildInjectHandoffBannerExpression({
			reason: `it's a "quoted" </script> case`,
		});
		// JSON.stringify is what makes this safe; assert the raw text never
		// lands unescaped in the emitted source.
		expect(expr).toContain(JSON.stringify(`it's a "quoted" </script> case`));
	});

	test("keeps the context visible until the user dismisses it", () => {
		const expr = buildInjectHandoffBannerExpression({
			reason: "read this later",
		});
		expect(expr).not.toContain("setTimeout");
		expect(expr).toContain("root.remove()");
	});
});
