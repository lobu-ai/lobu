import { beforeAll, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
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
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let finalizeSyncResult: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let finalizeLikedTweetsResult: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let finalizeDmSyncResult: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let buildHomeFeedTweets: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let parseUsernameFromStatusPath: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let isHomeFeedNoise: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let parseBrowserDmResponse: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let XConnector: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let normalizeXPostUrl: any;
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
let guardXReplyDispatch: typeof import("../x").guardXReplyDispatch;

beforeAll(async () => {
	const mod = await import("../x");
	parseBrowserSearchResponse = mod.parseBrowserSearchResponse;
	parseBrowserTimelineResponse = mod.parseBrowserTimelineResponse;
	parseBrowserTimelinePage = mod.parseBrowserTimelinePage;
	parseBrowserDmResponse = mod.parseBrowserDmResponse;
	extractTweetsFromInstructions = mod.extractTweetsFromInstructions;
	finalizeSyncResult = mod.finalizeSyncResult;
	finalizeLikedTweetsResult = mod.finalizeLikedTweetsResult;
	finalizeDmSyncResult = mod.finalizeDmSyncResult;
	buildHomeFeedTweets = mod.buildHomeFeedTweets;
	parseUsernameFromStatusPath = mod.parseUsernameFromStatusPath;
	isHomeFeedNoise = mod.isHomeFeedNoise;
	XConnector = mod.default;
	normalizeXPostUrl = mod.normalizeXPostUrl;
	assertXPageOpen = mod.assertXPageOpen;
	prepareXReply = mod.prepareXReply;
	truncateHandoffReason = mod.truncateHandoffReason;
	buildInjectHandoffBannerExpression = mod.buildInjectHandoffBannerExpression;
	extractBottomCursor = mod.extractBottomCursor;
	readGraphqlCursor = mod.readGraphqlCursor;
	replaceGraphqlCursor = mod.replaceGraphqlCursor;
	xGraphqlInterceptPattern = mod.xGraphqlInterceptPattern;
	guardXReplyDispatch = mod.guardXReplyDispatch;
});

describe("X GraphQL response matching", () => {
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

describe("parseUsernameFromStatusPath", () => {
	test("extracts handle from a status permalink", () => {
		expect(parseUsernameFromStatusPath("/alice/status/100")).toBe("alice");
		expect(parseUsernameFromStatusPath("https://x.com/bob/status/200")).toBe(
			"bob",
		);
		expect(parseUsernameFromStatusPath("")).toBe("");
	});
});

describe("isHomeFeedNoise", () => {
	test("drops empty, short, and promoted rows", () => {
		expect(isHomeFeedNoise("")).toBe(true);
		expect(isHomeFeedNoise("hi")).toBe(true);
		expect(
			isHomeFeedNoise("Promoted · buy this thing now with extra words"),
		).toBe(true);
		expect(
			isHomeFeedNoise("A genuine tweet with enough body to pass the filter"),
		).toBe(false);
	});
});

describe("buildHomeFeedTweets", () => {
	test("maps cs_scrape rows to tweets with ids and usernames", () => {
		const tweets = buildHomeFeedTweets([
			{
				id: "100",
				body: "hello from the home timeline",
				status_path: "/alice/status/100",
				published_at: "2026-06-30T18:41:53.000Z",
			},
			{
				id: "101",
				body: "Promoted · skip me",
				status_path: "/ad/status/101",
			},
		]);
		expect(tweets).toHaveLength(1);
		expect(tweets[0]).toMatchObject({
			id: "100",
			text: "hello from the home timeline",
			username: "alice",
		});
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

describe("XConnector home_feed", () => {
	test("declares a home_feed feed with no required search fields", () => {
		const def = new XConnector().definition;
		expect(def.feeds.home_feed).toBeDefined();
		expect(def.feeds.home_feed.configSchema.required).toBeUndefined();
	});

	test("syncHomeFeed dispatches cs_scrape and maps rows to events", async () => {
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		const dispatcher = {
			dispatch: async (action: string, input: Record<string, unknown>) => {
				calls.push({ action, input });
				return {
					tab_id: 1,
					cs_scrape: true,
					result: {
						loggedIn: true,
						rows: [
							{
								id: "111",
								body: "first tweet on my timeline",
								avatar_url:
									"https://pbs.twimg.com/profile_images/111/synthetic_x96.jpg",
								status_path: "/alice/status/111",
								published_at: "2026-06-30T12:00:00.000Z",
							},
							{
								id: "222",
								body: "second tweet on my timeline",
								status_path: "/bob/status/222",
								published_at: "2026-06-30T11:00:00.000Z",
							},
						],
					},
				};
			},
		};

		const connector = new XConnector();
		const ctx = {
			feedKey: "home_feed",
			config: { max_scrolls: 4 },
			checkpoint: {},
			browser: dispatcher,
		};
		const res = await runSync(connector, ctx);

		expect(calls).toHaveLength(1);
		expect(calls[0].action).toBe("navigate");
		expect(calls[0].input.cs_scrape).toBe(true);
		expect(calls[0].input.persistent).toBe(false);
		expect(calls[0].input.focus).toBe(false);
		expect(calls[0].input.url).toBe("https://x.com/home");
		expect(
			(calls[0].input.scrape_config as { scroll: { max: number } }).scroll.max,
		).toBe(4);

		expect(res.events).toHaveLength(2);
		expect(res.events[0].origin_id).toBe("111");
		expect(res.events[1].origin_id).toBe("222");
		// An avatar the tab rendered is kept; a lazy, unrendered one is omitted.
		expect(res.events[0].metadata.author_avatar_url).toBe(
			"https://pbs.twimg.com/profile_images/111/synthetic_x96.jpg",
		);
		expect(res.events[1].metadata).not.toHaveProperty("author_avatar_url");
		expect(res.metadata.backend).toBe("extension-cs-scrape");
		// Default: timeline authors stay link-only.
		for (const event of res.events) {
			expect(event.metadata.create_authors).toBe(false);
		}

		const optedIn = await runSync(new XConnector(), {
			...ctx,
			config: { max_scrolls: 4, create_authors: true },
		});
		expect(optedIn.events).toHaveLength(2);
		for (const event of optedIn.events) {
			expect(event.metadata.create_authors).toBe(true);
		}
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

	test("throws a clear error when not logged into X", async () => {
		const dispatcher = {
			dispatch: async () => ({ result: { loggedIn: false, rows: [] } }),
		};
		const connector = new XConnector();
		const ctx = {
			feedKey: "home_feed",
			config: {},
			checkpoint: {},
			browser: dispatcher,
		};
		await expect(runSync(connector, ctx)).rejects.toThrow(/Not logged into X/);
	});

	// The cs_scrape result prod recorded while X had the account locked: the
	// page still counted as signed in and the run "succeeded" with 0 posts.
	test("fails on X's account check instead of syncing an empty timeline", async () => {
		const dispatcher = {
			dispatch: async () => ({
				tab_id: 1,
				cs_scrape: true,
				result: {
					host: "x.com",
					rows: [],
					count: 0,
					loggedIn: true,
					landedUrl: "https://x.com/account/access",
				},
			}),
		};
		await expect(
			runSync(new XConnector(), {
				feedKey: "home_feed",
				config: {},
				checkpoint: {},
				browser: dispatcher,
			}),
		).rejects.toThrow(/x\.com\/account\/access/);
	});

	test("home_feed configSchema accepts min_scrolls + max_scrolls", () => {
		const props = new XConnector().definition.feeds.home_feed.configSchema
			.properties as Record<string, { type?: string }>;
		expect(props.max_scrolls?.type).toBe("integer");
		expect(props.min_scrolls?.type).toBe("integer");
	});

	test("home_feed no longer offers unattended user-tab mutation", () => {
		const props = new XConnector().definition.feeds.home_feed.configSchema
			.properties as Record<string, { type?: string }>;
		expect(props.use_existing_tab).toBeUndefined();
	});

	test("old feed config cannot re-enable unattended user-tab mutation", async () => {
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		const dispatcher = {
			dispatch: async (action: string, input: Record<string, unknown>) => {
				calls.push({ action, input });
				return {
					tab_id: 1,
					cs_scrape: true,
					result: {
						loggedIn: true,
						rows: [
							{
								id: "111",
								body: "first tweet on my timeline",
								status_path: "/alice/status/111",
								published_at: "2026-06-30T12:00:00.000Z",
							},
						],
					},
				};
			},
		};

		const connector = new XConnector();
		const res = await runSync(connector, {
			feedKey: "home_feed",
			config: { max_scrolls: 4, use_existing_tab: true },
			checkpoint: {},
			browser: dispatcher,
		});

		expect(calls).toHaveLength(1);
		expect(calls[0].input.existing_tab_match).toBeUndefined();
		expect(res.events).toHaveLength(1);
		expect(res.metadata.backend).toBe("extension-cs-scrape");
	});

	test("without use_existing_tab no existing_tab_match is sent and backend stays extension-cs-scrape", async () => {
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		const dispatcher = {
			dispatch: async (action: string, input: Record<string, unknown>) => {
				calls.push({ action, input });
				return {
					tab_id: 1,
					cs_scrape: true,
					result: {
						loggedIn: true,
						rows: [
							{
								id: "111",
								body: "first tweet on my timeline",
								status_path: "/alice/status/111",
								published_at: "2026-06-30T12:00:00.000Z",
							},
						],
					},
				};
			},
		};

		const connector = new XConnector();
		const res = await runSync(connector, {
			feedKey: "home_feed",
			config: { max_scrolls: 4 },
			checkpoint: {},
			browser: dispatcher,
		});

		expect(calls).toHaveLength(1);
		expect(calls[0].input.existing_tab_match).toBeUndefined();
		expect(res.metadata.backend).toBe("extension-cs-scrape");
	});

	test("min_scrolls/max_scrolls pick a scroll budget in range each run", async () => {
		const scrollMaxes: number[] = [];
		const dispatcher = {
			dispatch: async (_action: string, input: Record<string, unknown>) => {
				scrollMaxes.push(
					(input.scrape_config as { scroll: { max: number } }).scroll.max,
				);
				return {
					tab_id: 1,
					cs_scrape: true,
					result: { loggedIn: true, rows: [] },
				};
			},
		};
		const connector = new XConnector();
		const realRandom = Math.random;
		// Force mid-range pick: min + floor(0.5 * (max-min+1)) = 8 + floor(2.5) = 10
		Math.random = () => 0.5;
		try {
			await runSync(connector, {
				feedKey: "home_feed",
				config: { min_scrolls: 8, max_scrolls: 12 },
				checkpoint: {},
				browser: dispatcher,
			});
		} finally {
			Math.random = realRandom;
		}
		expect(scrollMaxes).toEqual([10]);
	});

	test("omitting min_scrolls keeps a fixed max_scrolls budget", async () => {
		const scrollMaxes: number[] = [];
		const dispatcher = {
			dispatch: async (_action: string, input: Record<string, unknown>) => {
				scrollMaxes.push(
					(input.scrape_config as { scroll: { max: number } }).scroll.max,
				);
				return {
					tab_id: 1,
					cs_scrape: true,
					result: { loggedIn: true, rows: [] },
				};
			},
		};
		const connector = new XConnector();
		await runSync(connector, {
			feedKey: "home_feed",
			config: { max_scrolls: 7 },
			checkpoint: {},
			browser: dispatcher,
		});
		expect(scrollMaxes).toEqual([7]);
	});
});

// ── prepare_reply ───────────────────────────────────────────────
//
// X ignores ?text= on every intent/compose URL, so typing into the composer is
// the only handoff that exists. These tests pin the two properties that matter:
// the draft lands verbatim, and nothing ever submits it.

/** A dispatcher that plays back a healthy x.com post page. */
function stagingDispatcher(
	overrides: {
		composerName?: string;
		stagedText?: string;
		currentUrl?: string;
		submitEnabled?: boolean;
		typedOutcome?: "confirmed" | "no_change" | "unverifiable";
		/** The composer sits below the fold, so only an offscreen snapshot lists it. */
		composerOffscreen?: boolean;
		a11ySnapshots?: readonly [
			{ refId: number; documentEpoch: number },
			...Array<{ refId: number; documentEpoch: number }>,
		];
	} = {},
) {
	const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
	let typedText = "";
	let treeReadCount = 0;
	const dispatcher = {
		dispatch: async (action: string, input: Record<string, unknown>) => {
			calls.push({ action, input });
			switch (action) {
				case "navigate":
					return {
						tab_id: 42,
						current_url: overrides.currentUrl ?? (input.url as string),
					};
				case "wait_for_selector":
					return { found: true };
				case "get_accessibility_tree": {
					const snapshots =
						overrides.a11ySnapshots ??
						([{ refId: 36, documentEpoch: 3 }] as const);
					const snapshot =
						snapshots[Math.min(treeReadCount, snapshots.length - 1)];
					treeReadCount += 1;
					// Like the extension's interactive filter: a node outside the
					// viewport is left out unless include_offscreen asks for it.
					const listsComposer =
						!overrides.composerOffscreen || input.include_offscreen === true;
					return {
						document_epoch: snapshot.documentEpoch,
						tree: [
							{ ref_id: 29, role: "button", name: "5 Replies. Reply" },
							...(listsComposer
								? [
										{
											ref_id: snapshot.refId,
											role: "textbox",
											name: overrides.composerName ?? "Post text",
										},
									]
								: []),
						],
					};
				}
				case "type_ref":
					typedText = input.text as string;
					return { typed: typedText.length, outcome: overrides.typedOutcome ?? "confirmed" };
				case "evaluate":
					return {
						value: {
							composers: 1,
							staged_text: overrides.stagedText ?? typedText,
							holds_draft: typedText !== "",
							submit_enabled: overrides.submitEnabled ?? true,
						},
					};
				default:
					return { ok: true };
			}
		},
	};
	return { dispatcher, calls };
}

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

	test("accepts either tweet_url or tweet_id, and always a body", () => {
		const schema = new XConnector().definition.actions.prepare_reply
			.inputSchema;
		expect(schema.required).toEqual(["body"]);
		expect(schema.anyOf).toEqual([
			{ required: ["tweet_url"] },
			{ required: ["tweet_id"] },
		]);
		// No maxLength: X's weighted count makes a code-unit cap wrong.
		expect(schema.properties.body.maxLength).toBeUndefined();
		// The composer does not reliably paint in a background tab, so staging
		// cannot offer an option that makes the action fail before it can type.
		expect(schema.properties.focus).toBeUndefined();
	});
});

describe("prepareXReply", () => {
	test("stages the draft verbatim and never submits", async () => {
		const { dispatcher, calls } = stagingDispatcher();
		const body =
			"nintendo didn't lose because they had principles — they bet on cartridges";

		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body,
		});

		expect(result.prepared).toBe(true);
		expect(result.submitted).toBe(false);
		expect(result.staged_text).toBe(body);
		expect(result.tweet_url).toBe(
			"https://x.com/i/web/status/2083959735481716957",
		);

		const typed = calls.find((c) => c.action === "type_ref");
		expect(typed?.input.text).toBe(body);
		expect(typed?.input.ref).toEqual({ ref_id: 36, document_epoch: 3 });
		// Omitting clear_first clears the box, which would destroy a user draft,
		// and require_empty has the extension refuse a box that is not empty.
		expect(typed?.input.clear_first).toBe(false);
		expect(typed?.input.require_empty).toBe(true);

		// The only click is the one that focuses the composer.
		const clicks = calls.filter((c) => c.action === "click_ref");
		expect(clicks).toHaveLength(1);
		expect(clicks[0].input.ref).toEqual({ ref_id: 36, document_epoch: 3 });
		// The guard token is stripped before reaching the extension.
		expect(clicks[0].input.allowed_click).toBeUndefined();
		// The composer click is origin-guarded like every other dispatch here —
		// X is an SPA and can navigate away between the wait and the click.
		expect(clicks[0].input.allowed_origins).toEqual([
			"x.com",
			"*.x.com",
			"twitter.com",
			"*.twitter.com",
		]);
	});

	// X normalizes the composer content, so an NFD draft reads back as NFC. That
	// is the same text, not a staging failure.
	test("accepts a draft that X re-composes to NFC", async () => {
		const body = "cafe\u0301 chess \u1E9B\u0323";
		const { dispatcher } = stagingDispatcher({
			stagedText: body.normalize("NFC"),
		});

		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body,
		});

		expect(result.prepared).toBe(true);
		expect(result.submitted).toBe(false);
	});

	// The draft rule: never overwrite or append to what the user (or an earlier
	// run) left in the reply box. The page's own read decides, before focusing.
	// X renders attached media beside the text box, in the same composer as the
	// toolbar, so a photo-only draft leaves the box itself empty.
	const emptyBox =
		'<div data-contents="true"><div data-block="true"><span><br data-text="true"></span></div></div>';
	/** X's reply composer: the text box, attachments beside it, then the toolbar. */
	const composerHtml = (
		box: string,
		{ media = "", obscured = false }: { media?: string; obscured?: boolean } = {},
	) =>
		`<div><div><div data-testid="tweetTextarea_0" contenteditable="true" role="textbox" aria-label="Post text"${obscured ? " data-obscured" : ""}>${box}</div></div>${media}<div data-testid="toolBar"><button data-testid="tweetButtonInline">Reply</button></div></div>`;
	/**
	 * A page the whole flow runs against: evaluate runs in it, the snapshot lists
	 * its textboxes (data-obscured stands in for the extension's hit test), and
	 * type_ref writes into the element its ref names, so typing into a box the
	 * reads never checked shows up.
	 */
	function composerPage(html: string) {
		const dom = new JSDOM(html, { runScripts: "outside-only" });
		const page = dom.window;
		Object.defineProperty(page.HTMLElement.prototype, "innerText", {
			get() {
				return this.textContent;
			},
		});
		const { dispatcher, calls } = stagingDispatcher();
		const reads: Array<Record<string, unknown>> = [];
		const refs = new Map<number, Element>();
		let epoch = 0;
		const hostError = (message: string, code: string) =>
			Object.assign(new Error(message), { code });
		const browser = {
			dispatch: async (action: string, input: Record<string, unknown>) => {
				if (action === "evaluate") {
					calls.push({ action, input });
					const value = await page.eval(String(input.expression));
					reads.push(value);
					return { value };
				}
				if (action === "get_accessibility_tree") {
					calls.push({ action, input });
					epoch += 1;
					refs.clear();
					const tree = [...page.document.querySelectorAll('[role="textbox"]')].map(
						(el, index) => {
							refs.set(index + 1, el);
							return {
								ref_id: index + 1,
								role: "textbox",
								name: el.getAttribute("aria-label") ?? "",
								...(el.hasAttribute("data-obscured") ? { obscured: true } : {}),
							};
						},
					);
					return { document_epoch: epoch, tree };
				}
				if (action === "type_ref") {
					calls.push({ action, input });
					const ref = input.ref as { ref_id: number; document_epoch: number };
					const field = ref.document_epoch === epoch ? refs.get(ref.ref_id) : undefined;
					if (!field) throw hostError("type_ref: stale ref", "STALE_REF");
					// Like the extension: require_empty needs an explicit
					// clear_first: false and refuses a box holding text or media;
					// clear_first (default true) replaces the box.
					if (input.require_empty === true) {
						if (input.clear_first !== false)
							throw hostError("type_ref: 'require_empty' needs 'clear_first': false", "VALIDATION");
						if (
							field.textContent?.trim() ||
							field.querySelector("img, video, audio, [contenteditable=false]")
						)
							throw hostError(
								"type_ref: the field already holds content (require_empty); nothing was typed",
								"FIELD_NOT_EMPTY",
							);
					}
					field.textContent =
						input.clear_first === false
							? `${field.textContent}${input.text}`
							: String(input.text);
					return { typed: String(input.text).length, outcome: "confirmed" };
				}
				return dispatcher.dispatch(action, input);
			},
		};
		const boxes = () => [...page.document.querySelectorAll('[data-testid="tweetTextarea_0"]')];
		return { page, calls, reads, boxes, browser };
	}
	const stageReply = (browser: {
		dispatch: (action: string, input: Record<string, unknown>) => Promise<unknown>;
	}) =>
		prepareXReply(browser, {
			tweetUrl: "2083959735481716957",
			body: "hi",
			banner: false,
		});
	const touchedComposer = (calls: Array<{ action: string }>) =>
		calls.filter((c) => c.action === "click_ref" || c.action === "type_ref");
	test.each([
		{ box: "<span>my own half-written reply</span>", media: "", prepares: false },
		{ box: '<img src="https://pbs.twimg.com/media/synthetic.jpg" alt="">', media: "", prepares: false },
		{
			box: emptyBox,
			media:
				'<div data-testid="attachments"><img src="https://pbs.twimg.com/media/synthetic.jpg" alt=""></div>',
			prepares: false,
		},
		{ box: emptyBox, media: "", prepares: true },
	])("reads the reply composer before typing: $box $media", async ({
		box,
		media,
		prepares,
	}) => {
		const { page, calls, reads, boxes, browser } = composerPage(composerHtml(box, { media }));
		try {
			if (prepares) {
				expect((await stageReply(browser)).staged_text).toBe("hi");
				expect(boxes()[0].textContent).toBe("hi");
			} else {
				await expect(stageReply(browser)).rejects.toThrow(
					/The reply composer already contains a draft/,
				);
				expect(touchedComposer(calls)).toEqual([]);
				expect(boxes()[0].innerHTML).toBe(box);
				// Browser action results are kept with the run: a refusal must not
				// carry off the draft the user left in X.
				expect(reads.some((read) => "staged_text" in read)).toBe(false);
			}
		} finally {
			page.close();
		}
	});

	// X's compose dialog over a reply box leaves two composer boxes in the
	// page. No read can say which one a ref types into, so nothing is typed.
	test("refuses while another composer is open over the reply box", async () => {
		const { page, calls, boxes, browser } = composerPage(
			composerHtml(emptyBox, { obscured: true }) + composerHtml(emptyBox),
		);
		try {
			await expect(stageReply(browser)).rejects.toThrow(/holds 2 composers/);
			expect(touchedComposer(calls)).toEqual([]);
			expect(boxes().map((box) => box.innerHTML)).toEqual([emptyBox, emptyBox]);
		} finally {
			page.close();
		}
	});

	// A covered "Post text" box (the extension's hit test) is not a candidate:
	// the ref goes to the one box a user could reach, the one the reads checked.
	test("types into the reachable composer, never a covered one", async () => {
		const { page, boxes, browser } = composerPage(
			`<div contenteditable="true" role="textbox" aria-label="Post text" data-obscured></div>${composerHtml(emptyBox)}`,
		);
		try {
			await stageReply(browser);
			expect(page.document.querySelector("[data-obscured]")?.textContent).toBe("");
			expect(boxes()[0].textContent).toBe("hi");
		} finally {
			page.close();
		}
	});

	// Attachments sit beside the box, in the composer holding the toolbar.
	// Without that composer the draft cannot be read, so it is not empty.
	test("refuses when the composer around the box cannot be found", async () => {
		const { page, calls, browser } = composerPage(
			`<div data-testid="tweetTextarea_0" contenteditable="true" role="textbox" aria-label="Post text">${emptyBox}</div>`,
		);
		try {
			await expect(stageReply(browser)).rejects.toThrow(/could not read the reply composer/);
			expect(touchedComposer(calls)).toEqual([]);
		} finally {
			page.close();
		}
	});

	// The read above runs before the composer is focused. A draft X restores
	// when the box takes focus (or the user typing) is caught by the read after
	// the click, and require_empty refuses text that lands later still.
	test("refuses a draft that appears between the read and the typing", async () => {
		const { page, boxes, calls, browser } = composerPage(composerHtml(emptyBox));
		try {
			const attempt = prepareXReply(
				{
					dispatch: async (action, input) => {
						if (action === "click_ref")
							boxes()[0].innerHTML = "<span>typed meanwhile</span>";
						return browser.dispatch(action, input);
					},
				},
				{ tweetUrl: "2083959735481716957", body: "hi", banner: false },
			);
			await expect(attempt).rejects.toThrow(
				/The reply composer already contains a draft/,
			);
			expect(boxes()[0].textContent).toBe("typed meanwhile");
			expect(calls.some((c) => c.action === "type_ref")).toBe(false);
		} finally {
			page.close();
		}
	});

	// Enter / Cmd+Enter submits a reply, so no key press leaves this flow, and
	// the only click allowed is the one that focuses the composer.
	test.each([
		{ action: "press_key", input: { key: "Enter" }, error: /blocked press_key/ },
		{
			action: "click_ref",
			input: { ref: { ref_id: 29, document_epoch: 3 } },
			error: /blocked click_ref/,
		},
	])("the dispatch guard refuses $action before it reaches the browser", async ({
		action,
		input,
		error,
	}) => {
		const { dispatcher, calls } = stagingDispatcher();
		await expect(
			guardXReplyDispatch(dispatcher).dispatch(action, { tab_id: 42, ...input }),
		).rejects.toThrow(error);
		expect(calls).toEqual([]);
	});

	test("errors instead of typing when no textbox is on the page", async () => {
		const { dispatcher } = stagingDispatcher();
		await expect(
			prepareXReply(
				{
					dispatch: async (action, input) => {
						if (action === "get_accessibility_tree") {
							return { document_epoch: 1, tree: [] };
						}
						return dispatcher.dispatch(action, input);
					},
				},
				{ tweetUrl: "2083959735481716957", body: "hi" },
			),
		).rejects.toThrow(/could not locate the reply composer/);
	});

	// X re-renders the timeline in place, so a ref captured before a render can
	// go stale between get_accessibility_tree and click_ref. The action must
	// re-extract and retry the click once instead of failing on a transient race.
	// The host's STALE_REF code decides; the message is only a rendering of it
	// (here the host's fallback when a step names no message).
	const staleRef = (message: string) =>
		Object.assign(new Error(message), { code: "STALE_REF" });
	test("retries once when the composer click hits a stale a11y ref", async () => {
		const { dispatcher, calls } = stagingDispatcher({
			a11ySnapshots: [
				{ refId: 36, documentEpoch: 3 },
				{ refId: 47, documentEpoch: 4 },
			],
		});
		let clickAttempts = 0;
		const result = await prepareXReply(
			{
				dispatch: async (action, input) => {
					if (action === "click_ref") {
						clickAttempts += 1;
						if (clickAttempts === 1) {
							throw staleRef("Chrome action 'click_ref' failed");
						}
					}
					return dispatcher.dispatch(action, input);
				},
			},
			{ tweetUrl: "2083959735481716957", body: "hi" },
		);

		expect(result.prepared).toBe(true);
		expect(clickAttempts).toBe(2);
		const trees = calls.filter((c) => c.action === "get_accessibility_tree");
		expect(trees).toHaveLength(2);
		const clicks = calls.filter((c) => c.action === "click_ref");
		expect(clicks).toHaveLength(1);
		const typed = calls.find((c) => c.action === "type_ref");
		expect(typed?.input.ref).toEqual({ ref_id: 47, document_epoch: 4 });
	});

	test("retries the focus and type once when typing hits a stale a11y ref", async () => {
		const { dispatcher, calls } = stagingDispatcher({
			a11ySnapshots: [
				{ refId: 36, documentEpoch: 3 },
				{ refId: 47, documentEpoch: 4 },
			],
		});
		let typeAttempts = 0;
		const result = await prepareXReply(
			{
				dispatch: async (action, input) => {
					if (action === "type_ref") {
						typeAttempts += 1;
						if (typeAttempts === 1) {
							throw staleRef("type_ref: stale ref (epoch 3)");
						}
					}
					return dispatcher.dispatch(action, input);
				},
			},
			{ tweetUrl: "2083959735481716957", body: "hi" },
		);

		expect(result.prepared).toBe(true);
		expect(typeAttempts).toBe(2);
		expect(
			calls.filter((c) => c.action === "get_accessibility_tree"),
		).toHaveLength(2);
		expect(calls.filter((c) => c.action === "click_ref")).toHaveLength(2);
		const typed = calls.find((c) => c.action === "type_ref");
		expect(typed?.input.ref).toEqual({ ref_id: 47, document_epoch: 4 });
	});

	test("fails when the composer click stays stale across the retry", async () => {
		const { dispatcher } = stagingDispatcher();
		await expect(
			prepareXReply(
				{
					dispatch: async (action, input) => {
						if (action === "click_ref") {
							throw staleRef("click_ref: stale ref (epoch 3)");
						}
						return dispatcher.dispatch(action, input);
					},
				},
				{ tweetUrl: "2083959735481716957", body: "hi" },
			),
		).rejects.toThrow(/stale ref/);
	});

	// Only the box X names "Post text" is the composer. Anything else, a submit
	// control or the same box in another UI language, refuses rather than
	// falling back to whichever textbox comes first.
	test.each(["Reply", "Gönderi metni"])(
		"refuses a textbox named %s instead of guessing",
		async (composerName) => {
			const { dispatcher, calls } = stagingDispatcher({ composerName });
			await expect(
				prepareXReply(dispatcher, {
					tweetUrl: "2083959735481716957",
					body: "hi",
				}),
			).rejects.toThrow(/could not locate the reply composer/);
			expect(
				calls.filter((c) => c.action === "click_ref" || c.action === "type_ref"),
			).toEqual([]);
		},
	);

	test("fails when the composer does not take the text", async () => {
		const { dispatcher } = stagingDispatcher({ typedOutcome: "no_change" });
		await expect(
			prepareXReply(dispatcher, {
				tweetUrl: "2083959735481716957",
				body: "hi",
			}),
		).rejects.toThrow(/did not take the text/);
	});

	test("fails loudly when the composer content does not match the draft", async () => {
		const { dispatcher } = stagingDispatcher({ stagedText: "half a dr" });
		await expect(
			prepareXReply(dispatcher, {
				tweetUrl: "2083959735481716957",
				body: "half a draft that got truncated",
			}),
		).rejects.toThrow(/does not match the draft/);
	});

	// X counts a URL as 23 characters however long it really is, and NFC-
	// normalizes first. A raw code-unit cap here would refuse to stage drafts X
	// accepts, so there is deliberately no pre-flight length check.
	test("stages a URL-bearing draft that exceeds 280 code units", async () => {
		const { dispatcher } = stagingDispatcher();
		const url = `https://example.com/${"path/".repeat(60)}`;
		const body = `worth a read ${url}`;
		expect(body.length).toBeGreaterThan(280);

		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body,
		});

		expect(result.prepared).toBe(true);
		expect(result.staged_text).toBe(body);
		expect(result.submit_blocked).toBe(false);
	});

	test("stages a CJK draft rather than guessing at weighted length", async () => {
		const { dispatcher } = stagingDispatcher();
		// 200 CJK characters weigh 400 to X but are only 200 code units — the
		// mirror image of the URL case, and equally not ours to adjudicate.
		const body = "検".repeat(200);

		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body,
		});

		expect(result.prepared).toBe(true);
		expect(result.staged_text).toBe(body);
	});

	test("reports X's own refusal via submit_blocked instead of guessing", async () => {
		const { dispatcher } = stagingDispatcher({ submitEnabled: false });

		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body: "a draft X will not accept as written",
		});

		// Still staged — the human is looking at the tab and can trim it there.
		expect(result.prepared).toBe(true);
		expect(result.submit_blocked).toBe(true);
		expect(result.message).toMatch(/Reply disabled/);
	});

	test("still rejects an empty body without touching the browser", async () => {
		const { dispatcher, calls } = stagingDispatcher();
		await expect(
			prepareXReply(dispatcher, {
				tweetUrl: "2083959735481716957",
				body: "   ",
			}),
		).rejects.toThrow(/must be non-empty/);
		expect(calls).toHaveLength(0);
	});

	// The a11y walker keeps only in-viewport nodes by default, and one image in
	// the post is enough to push X's reply composer past the fold (measured:
	// innerHeight 779, composer top 830). The extraction would then find no
	// textbox and the run would die claiming the composer does not exist, on a
	// page that plainly has one.
	test("finds a reply composer below the fold", async () => {
		const { dispatcher } = stagingDispatcher({ composerOffscreen: true });
		const result = await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body: "hi",
		});
		expect(result.prepared).toBe(true);
	});

	test("reports the auth wall instead of typing into a logged-out page", async () => {
		const { dispatcher, calls } = stagingDispatcher({
			currentUrl: "https://x.com/i/flow/login",
		});
		const result = await new XConnector().execute({
			actionKey: "prepare_reply",
			input: { tweet_id: "2083959735481716957", body: "hi" },
			credentials: null,
			config: {},
			browser: dispatcher,
		});
		expect(result).toMatchObject({
			success: false,
			error: expect.stringMatching(/Not logged into X/),
			error_code: "AUTH_MISSING",
		});
		expect(calls.some((call) => call.action === "click_ref")).toBe(false);
	});
});

describe("prepare_reply page activation", () => {
	test("requires the exact user-opened page instead of selecting a browser", async () => {
		const { dispatcher, calls } = stagingDispatcher();

		await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body: "staged only after I visit the post",
		});

		const navigate = calls.find((call) => call.action === "navigate");
		expect(navigate?.input.require_page_activation).toBe(true);
		expect(navigate?.input).not.toHaveProperty("open_in_new_tab");
		expect(navigate?.input).not.toHaveProperty("target_browser_connection_id");
	});

	test("never leaks the internal allowed_click guard token to the extension", async () => {
		const { dispatcher, calls } = stagingDispatcher();

		await prepareXReply(dispatcher, {
			tweetUrl: "2083959735481716957",
			body: "check the click payload",
		});

		const click = calls.find((c) => c.action === "click_ref");
		expect(click).toBeDefined();
		// allowed_click is the internal guard token and must still be stripped.
		expect(click?.input).not.toHaveProperty("allowed_click");
	});
});

// A draft with no reason attached is just text in a box — the "why" is most of
// what you need to accept, edit or bin it. linkedin.prepare_comment already
// injects this banner; X did not.
describe("prepare_reply handoff banner", () => {
	test("injects the reason above the composer", async () => {
		const { dispatcher, calls } = stagingDispatcher();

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
		const { dispatcher, calls } = stagingDispatcher();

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
		const { dispatcher } = stagingDispatcher();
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
