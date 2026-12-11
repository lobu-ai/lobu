/**
 * LinkedIn Connector
 *
 * Live browser feeds (home_feed, company_updates, jobs) scraped via the paired
 * Owletto Chrome extension's network-intercept / content-script primitives.
 * The extension runs inside the user's real Chrome session — no Playwright,
 * no cookie cache, no `--remote-debugging-port` plumbing. We attach the CDP
 * Network domain in the user's signed-in tab, drive scroll pagination, and
 * parse the Voyager API responses the page emits. Auth is implicit: the user
 * is already signed into linkedin.com in the paired Chrome. If no online
 * Owletto extension is reachable in the connection's org, these syncs fail
 * fast with a clear "no paired Owletto extension" error.
 *
 * Write handoff: `prepare_comment` waits for the user to open the exact post,
 * fills that page's comment composer, and stops. The human clicks Post
 * themselves — Lobu never submits the comment.
 *
 * Closed-loop (optional): `verify_staged_comment` re-opens the post and scrapes
 * comments to check whether the human actually posted the draft.
 * Staging ≠ verified posted.
 */

import {
  buildInjectHandoffBannerExpression as buildSharedHandoffBannerExpression,
  requireBrowser,
  truncateHandoffReason as truncateSharedHandoffReason,
  type ActionContext,
  type ActionResult,
  type ChromeActionDispatcher,
  type RuntimeConnectorDefinition,
  ConnectorRuntime,
  calculateEngagementScore,
  createHttpClient,
  type EventAttributionRule,
  type EventEnvelope,
  extensionDomScrape,
  extensionNetworkSync,
  type SyncContext,
  type SyncResult,
} from "@lobu/connector-sdk";
import {
  LINKEDIN_IDENTITY,
  normalizeLinkedInCompanySlug,
  normalizeLinkedInMemberId,
  normalizeLinkedInSlug,
} from "./linkedin-identity.js";
import { setLinkedInLike } from "./linkedin-like.js";
import {
  DAILY_CONNECTION_REQUEST_LIMIT,
  listLinkedInSentInvitations,
  removeLinkedInConnection,
  sendLinkedInConnectionRequest,
  setLinkedInFollow,
  withdrawLinkedInConnectionRequest,
} from "./linkedin-network.js";
import {
  observeLinkedInInbox,
  lookupLinkedInConversations,
  readLinkedInInbox,
  sendLinkedInMessage,
  syncLinkedInDirectMessages,
  type LinkedInInboxCheckpoint,
} from "./linkedin-inbox.js";
import { prepareLinkedInDraft } from "./linkedin-drafts.js";
import {
  decodeLinkedInRedirect,
  LinkedInInputError,
  readLinkedInCompany,
  readLinkedInProfile,
  readSearchPage,
  requiredText as requireLinkedInText,
  runAction as runLinkedInReadAction,
  searchLinkedInCompanies,
  searchLinkedInPeople,
  stripMore,
  withLineBreaks,
} from "./linkedin-search.js";
import {
  LINKEDIN_ALLOWED_ORIGINS,
  LINKEDIN_HOME_URL,
  LINKEDIN_LOGGED_OUT_WHEN,
  linkedInLoggedOutResult,
} from "./linkedin-browser-script.js";

// ── Types ──────────────────────────────────────────────────────

/** Live feed cursors (last_post_id / last_job_id / last_timestamp). */
interface LinkedInCheckpoint extends LinkedInInboxCheckpoint {
  last_post_id?: string;
  last_job_id?: string;
  last_timestamp?: string;
}

interface LinkedInConfig {
  company_url?: string;
  max_scrolls?: number;
  min_scrolls?: number;
  create_engager_people?: boolean;
}

interface LinkedInPost {
  id: string;
  text: string;
  author: string;
  authorHeadline?: string;
  /** Immutable `urn:li:fsd_profile:<id>` tail — primary identity when present. */
  authorMemberId?: string;
  /** Canonical `/in/<slug>` vanity id — soft identity alongside member id. */
  authorSlug?: string;
  /** Canonical `/company/<slug>` when the actor is a company page. */
  authorCompanySlug?: string;
  likes: number;
  comments: number;
  shares: number;
  publishedAt: Date;
}

interface LinkedInJob {
  id: string;
  title: string;
  location: string;
  postedAt: Date;
  url: string;
  description?: string;
}

function normalizeCheckpointPostId(postId?: string): string | undefined {
  if (!postId) return undefined;
  return postId.startsWith("li_post_")
    ? postId.slice("li_post_".length)
    : postId;
}

// ── Identity attributions ──────────────────────────────────────

/**
 * Link a post written by a company page to a `company` entity keyed on the
 * page's `/company/<slug>`. Like person authors, a company that authors a post
 * is a real source, so it is minted on no match; a workspace without a
 * `company` entity type skips the mint. Companies that are only mentioned or
 * anchored in someone else's post get no rule, matching person mentions.
 */
const LINKEDIN_COMPANY_AUTHOR_ATTRIBUTION: EventAttributionRule = {
  name: "company_author",
  role: "authored_by",
  autoCreate: true,
  target: {
    entityType: "company",
    titlePath: "author_name",
    identities: [
      {
        namespace: LINKEDIN_IDENTITY.COMPANY_SLUG,
        eventPath: "metadata.author_company_slug",
      },
    ],
  },
  traits: {
    linkedin_url: {
      eventPath: "metadata.author_company_url",
      mergeStrategy: "prefer_non_empty",
    },
  },
};

/**
 * Engager-type people (reactors, commenters, the comment being replied to) are
 * mostly one-off strangers. The home_feed `create_engager_people` setting is
 * stamped on each event; when it is false these roles still link to people who
 * already exist but never create new ones. Events without the stamp keep
 * creating, so the default and older events are unchanged.
 */
const CREATE_ENGAGER_PEOPLE_GATE = {
  path: "metadata.create_engager_people",
  notEquals: false,
} as const;

/**
 * Link a live `post` to its author. The Voyager feed (company_updates) exposes
 * the actor's immutable `urn:li:fsd_profile:<id>` as `author_member_id` plus the
 * `/in/<slug>`. Both are identities; NEITHER is `primary` — they match
 * EQUAL-WEIGHT so a slug-only person and a later member-id sighting union onto
 * one entity instead of forking. Real authors, so mint on no match.
 */
const LINKEDIN_POST_AUTHOR_ATTRIBUTIONS: EventAttributionRule[] = [
  {
    role: "authored_by",
    autoCreate: true,
    target: {
      entityType: "person",
      titlePath: "author_name",
      identities: [
        {
          namespace: LINKEDIN_IDENTITY.MEMBER_ID,
          eventPath: "metadata.author_member_id",
        },
        {
          namespace: LINKEDIN_IDENTITY.SLUG,
          eventPath: "metadata.author_linkedin_slug",
        },
      ],
    },
    traits: {
      linkedin_headline: {
        eventPath: "metadata.author_headline",
        mergeStrategy: "prefer_non_empty",
      },
      last_linkedin_post_at: {
        eventPath: "occurred_at",
        mergeStrategy: "overwrite",
      },
    },
  },
  LINKEDIN_COMPANY_AUTHOR_ATTRIBUTION,
];

/**
 * Link every stored 1:1 message to the member on the other side, whoever sent
 * it, so that person's page holds both sides of the conversation. The member
 * id and slug match equal-weight, like a post author's, so a person known by
 * either one is found and a sighting with both unions them. A real contact, so
 * mint on no match.
 */
const LINKEDIN_DIRECT_MESSAGE_ATTRIBUTIONS: EventAttributionRule[] = [
  {
    role: "about",
    autoCreate: true,
    target: {
      entityType: "person",
      titlePath: "metadata.counterpart_name",
      identities: [
        {
          namespace: LINKEDIN_IDENTITY.MEMBER_ID,
          eventPath: "metadata.counterpart_member_id",
        },
        {
          namespace: LINKEDIN_IDENTITY.SLUG,
          eventPath: "metadata.counterpart_slug",
        },
      ],
    },
  },
];

/**
 * Attribute only people whose `linkedin_slug` was resolved from the row's
 * profile links. The engine skips rules with no resolved identity, so a card
 * that exposes no link for a member cannot create a name-only entity for them.
 * When an engagement card exposes links for both members, it carries both
 * slugs so the author can be minted instead of being dropped.
 */
const LINKEDIN_HOME_FEED_ATTRIBUTIONS: EventAttributionRule[] = [
  {
    name: "author",
    role: "authored_by",
    autoCreate: true,
    target: {
      entityType: "person",
      titlePath: "author_name",
      identities: [
        {
          namespace: LINKEDIN_IDENTITY.SLUG,
          eventPath: "metadata.author_linkedin_slug",
        },
      ],
    },
    traits: {
      linkedin_url: {
        eventPath: "metadata.author_profile_url",
        mergeStrategy: "prefer_non_empty",
      },
    },
  },
  LINKEDIN_COMPANY_AUTHOR_ATTRIBUTION,
  {
    name: "engager",
    role: "performed_by",
    autoCreate: true,
    target: {
      entityType: "person",
      createWhen: CREATE_ENGAGER_PEOPLE_GATE,
      titlePath: "metadata.social_actor",
      identities: [
        {
          namespace: LINKEDIN_IDENTITY.SLUG,
          eventPath: "metadata.social_actor_slug",
        },
      ],
    },
    traits: {
      linkedin_url: {
        eventPath: "metadata.social_actor_profile_url",
        mergeStrategy: "prefer_non_empty",
      },
    },
  },
];

/** A visible comment links its author to the author of the parent post. */
const LINKEDIN_HOME_COMMENT_ATTRIBUTIONS: EventAttributionRule[] = [
  {
    name: "commenter",
    role: "authored_by",
    autoCreate: true,
    target: {
      entityType: "person",
      createWhen: CREATE_ENGAGER_PEOPLE_GATE,
      titlePath: "author_name",
      identities: [
        {
          namespace: LINKEDIN_IDENTITY.SLUG,
          eventPath: "metadata.author_linkedin_slug",
        },
      ],
    },
    traits: {
      linkedin_url: {
        eventPath: "metadata.author_profile_url",
        mergeStrategy: "prefer_non_empty",
      },
    },
  },
  {
    name: "post_author",
    role: "about",
    autoCreate: true,
    target: {
      entityType: "person",
      titlePath: "metadata.parent_author",
      identities: [
        {
          namespace: LINKEDIN_IDENTITY.SLUG,
          eventPath: "metadata.parent_author_linkedin_slug",
        },
      ],
    },
    traits: {
      linkedin_url: {
        eventPath: "metadata.parent_author_profile_url",
        mergeStrategy: "prefer_non_empty",
      },
    },
  },
  {
    name: "parent_comment_author",
    role: "mentions",
    autoCreate: true,
    target: {
      entityType: "person",
      createWhen: CREATE_ENGAGER_PEOPLE_GATE,
      titlePath: "metadata.parent_comment_author",
      identities: [
        {
          namespace: LINKEDIN_IDENTITY.SLUG,
          eventPath: "metadata.parent_comment_author_linkedin_slug",
        },
      ],
    },
    traits: {
      linkedin_url: {
        eventPath: "metadata.parent_comment_author_profile_url",
        mergeStrategy: "prefer_non_empty",
      },
    },
  },
];

// ── Home-feed content-script scrape contract ────────────────────
//
// The personalized home feed (linkedin.com/feed/) is the ONE feed that can't
// be read via network capture: attaching the CDP debugger stops the feed from
// rendering, so the Voyager responses never arrive. Instead we drive the
// extension's `cs_scrape` op (a content script, no debugger) with a declarative
// selector config defined here. The extension runs a site-agnostic scrape
// engine — the LinkedIn selectors live in this connector, not the extension.

/** One profile/company anchor scraped from a home-feed card. */
interface HomeFeedLink {
  /** The `/in/<slug>` or `/company/<slug>` href. */
  href?: string;
  /**
   * The anchor's accessible name — LinkedIn renders these as `View <Name>'s
   * profile` (person) or `View company: <Name>` (company). Used to match an
   * anchor to the actor/author named elsewhere in the card, so identity never
   * depends on link order.
   */
  name?: string;
}

/** One profile photo or company logo scraped from inside a profile anchor. */
interface HomeFeedAvatar {
  url?: string;
  /** The img alt, which repeats the anchor's accessible name. */
  name?: string;
}

/** One media URL scraped from a feed card. */
interface HomeFeedMedia {
  url?: string;
  alt_text?: string;
}

/** A row produced by the extension's cs_scrape from HOME_FEED_SCRAPE_CONFIG. */
interface HomeFeedRow {
  /** The componentkey token (base64url-ish, NOT a numeric activity id). */
  id?: string;
  /** The whole card's text: header, banners and counts feed author parsing. */
  body?: string;
  /**
   * The row's own post/comment body paragraphs, without the card header,
   * counts, or nested comments. This is what becomes `payload_text`.
   */
  text_boxes?: Array<{ text?: string }>;
  author?: string;
  /**
   * The post-author's name, read from the card's control-menu button
   * (`aria-label="Open control menu for post by <Author>"`). LinkedIn names the
   * author here on the observed plain, engagement, promoted, and company card
   * shapes, regardless of link order. This is preferred over the body-text
   * heuristic when present.
   */
  author_control_label?: string;
  /**
   * Post permalink, when a row carries one. The scrape spec that fed this is
   * inert on current cards (see `post_url` in HOME_FEED_SCRAPE_CONFIG), so
   * treat it as best-effort and prefer `post_identity` for durable identity.
   */
  post_url?: string;
  /**
   * Rendered identifier carrying the stable post id: a readable shareId /
   * ugcPostId / activity URN, or the encoded comment-tools id that
   * `decodeHomeFeedPostIdentity` turns into a URN before ingestion.
   */
  post_identity?: string;
  /** Every profile/company anchor in the card, each with its accessible name. */
  links?: HomeFeedLink[];
  /** Every profile photo / company logo in the card, matched to names like `links`. */
  avatars?: HomeFeedAvatar[];
  /** Media that belongs to a top-level post (nested comment media excluded). */
  post_media?: HomeFeedMedia[];
  /** Media that belongs to a visible comment row. */
  comment_media?: HomeFeedMedia[];
  /** Dedicated engagement-summary values, never inferred from post prose. */
  reaction_count_text?: string;
  reaction_count_label?: string;
  comment_count_text?: string;
  comment_count_label?: string;
  repost_count_text?: string;
  repost_count_label?: string;
  /** Explicit browser-runtime proof that the post's thread was fully expanded. */
  comment_coverage?: HomeFeedCommentCoverage;
  /** Durable identity of an enclosing comment when this row is a nested reply. */
  parent_comment_identity?: string;
}

interface HomeFeedCommentCoverage {
  expected: number;
  collected: number;
  complete: boolean;
  timedOut?: boolean;
}

const HOME_FEED_COMMENT_COUNT_TEXT_SELECTOR =
  ':scope:not([id^="replaceableComment_"]) div:has(+ hr + div button[aria-label="Open reactions menu"]):not([id^="replaceableComment_"] *) > div:last-child > div:first-child, .social-details-social-counts__comments, .social-details-social-counts__comments-count';
const HOME_FEED_COMMENT_COUNT_LABEL_SELECTOR =
  '.social-details-social-counts [aria-label*="comment" i], [aria-label$=" comment" i]:not([id^="replaceableComment_"] *), [aria-label$=" comments" i]:not([id^="replaceableComment_"] *)';
const HOME_FEED_POST_CONTROL_SELECTOR =
  '[role="button"]:not([id^="replaceableComment_"] *):not([componentkey^="commentsSectionContainer"] *), button:not([id^="replaceableComment_"] *):not([componentkey^="commentsSectionContainer"] *), a:not([id^="replaceableComment_"] *):not([componentkey^="commentsSectionContainer"] *)';
const HOME_FEED_POST_IDENTITY_SELECTOR =
  ':is([id*="shareId="], [id*="ugcPostId="], [id*="urn:li:activity:"], [id*="-replaceableCommentTools"]):not([id^="replaceableComment_"]):not([id^="replaceableComment_"] *)';

/** Current comment-tool ids encode a typed post URN, followed by the recycled
 * card key. Decode only the typed prefix: field 1 is activity, field 2 ugcPost,
 * and field 3 groupPost. Each contains field 1 as a protobuf sint64 (ZigZag);
 * groupPost contains the group id in field 1 and the post id in field 2.
 * Native comment URNs and live post URLs confirm those namespaces. */
function decodeHomeFeedPostIdentity(
  raw: string | undefined
): string | undefined {
  const marker = "-replaceableCommentTools";
  if (!raw?.includes(marker)) return raw;
  const invalid = () =>
    new Error(
      "LinkedIn returned an invalid encoded post identity. No home-feed events were persisted."
    );
  let bytes: string;
  try {
    bytes = atob(
      raw.slice(0, raw.indexOf(marker)).replace(/-/g, "+").replace(/_/g, "/")
    );
  } catch {
    throw invalid();
  }
  const tag = bytes.charCodeAt(0);
  if (
    (tag !== 10 && tag !== 18 && tag !== 26) ||
    bytes.length < 4 ||
    bytes.length > (tag === 26 ? 24 : 13) ||
    bytes.charCodeAt(1) !== bytes.length - 2 ||
    bytes.charCodeAt(2) !== 8
  ) {
    throw invalid();
  }
  let offset = 3;
  const readId = (minimum: bigint) => {
    let encoded = 0n;
    for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
      const byte = bytes.charCodeAt(offset++);
      encoded |= BigInt(byte & 127) << BigInt(shift);
      if (byte & 128) continue;
      if ((encoded & 1n) !== 0n || encoded >= 1n << 64n || encoded < minimum) {
        throw invalid();
      }
      return encoded >> 1n;
    }
    throw invalid();
  };
  // Group ids can be smaller than post ids, but must still be positive.
  const firstId = readId(tag === 26 ? 2n : 200_000n);
  if (tag === 26) {
    if (bytes.charCodeAt(offset++) !== 16) throw invalid();
    const postId = readId(200_000n);
    if (offset !== bytes.length) throw invalid();
    return `urn:li:groupPost:${firstId}-${postId}`;
  }
  if (offset !== bytes.length) throw invalid();
  return `urn:li:${tag === 10 ? "activity" : "ugcPost"}:${firstId}`;
}

// A fenced dispatch discards every row it collected, so an oversized scrape
// repeats forever (prod hit `run timed out after 90000ms` on this feed).
// Target a 60s dispatch within Owletto's 90s run fence: reserve 23s for
// navigation (20s load wait + up to 3s settle in tools.js) and 12s for
// deadline overrun and harvesting. This is a cooperative expansion deadline,
// not a hard scrape timeout: the engine stops scrolling after observing it,
// then finishes harvesting. DOM work and anchor-lock waits can still overrun.
const HOME_FEED_SCRAPE_DEADLINE_MS = 25_000;

/**
 * Selectors for the virtualized linkedin.com/feed/ DOM. Home-feed posts are
 * componentkey divs with no activity urn, so the row id is the componentkey
 * token (NOT numeric). These selectors live here, not in the extension.
 */
const HOME_FEED_SCRAPE_CONFIG = {
  // Current LinkedIn pages scroll inside <main>, not document/window.
  scroll: { max: 8, stall: 3, waitMs: 1500, deep: true },
  loggedOutWhen: LINKEDIN_LOGGED_OUT_WHEN,
  rowSelector:
    'div[componentkey^="expanded"][componentkey*="FeedType_MAIN_FEED_RELEVANCE"], [id^="replaceableComment_urn:li:comment:"]',
  expandRows: {
    // Only actual post containers start with `expanded`; helper/component rows
    // share the FeedType suffix but must never drive another post's controls.
    rowSelector:
      'div[componentkey^="expanded"][componentkey*="FeedType_MAIN_FEED_RELEVANCE"]',
    // LinkedIn swaps the whole card for a fresh element mid-expansion (sorting
    // by "Most recent" is enough to trigger it). Without a row-local durable
    // id the extension cannot tell a replacement from a recycled slot, so it
    // abandons the thread. Same selector as post_identity below: the two must
    // resolve to the same post or expansion proof binds to the wrong row.
    identity: {
      selector: HOME_FEED_POST_IDENTITY_SELECTOR,
      take: "attr",
      attr: "id",
      // Exclude the recycled card-key suffix from expansion ownership.
      regex: "^(.*?)(?:-replaceableCommentTools|$)",
      group: 1,
    },
    expected: {
      // Keep this aligned with the post-level comment count fields below. The
      // count is not always interactive: LinkedIn also renders it as a plain
      // counter wrapper or an aria-labelled span.
      selector: `${HOME_FEED_COMMENT_COUNT_TEXT_SELECTOR}, ${HOME_FEED_COMMENT_COUNT_LABEL_SELECTOR}, ${HOME_FEED_POST_CONTROL_SELECTOR}`,
      textRegex: "^\\d[\\d,.]*(?:\\s*[kmb])?\\s+comments?",
      textRegexFlags: "i",
      regex: "(\\d[\\d,.]*(?:\\s*[kmb])?)\\s+comments?",
      regexFlags: "i",
    },
    items: {
      selector: '[id^="replaceableComment_urn:li:comment:"]',
      idAttr: "id",
    },
    open: {
      selector: '[role="button"], button, a',
      textRegex: "^\\d[\\d,.]*(?:\\s*[kmb])?\\s+comments?",
      textRegexFlags: "i",
    },
    sort: {
      triggerSelector: '[role="button"], button',
      triggerTextRegex: "^Most relevant$|^Most recent$",
      triggerTextRegexFlags: "i",
      selectedTextRegex: "^Most recent$",
      selectedTextRegexFlags: "i",
      optionSelector: '[role="menuitem"]',
      optionTextRegex: "^Most recent\\b",
      optionTextRegexFlags: "i",
      maxWaitMs: 1500,
    },
    more: {
      selector: '[role="button"], button, a',
      textRegex:
        "^(?:(?:See|Load|View)\\s+\\d[\\d,.]*\\s+(?:more\\s+)?comments?|(?:See|Load|View)\\s+(?:more|previous)\\s+(?:comments?|replies)|\\d[\\d,.]*\\s+replies)\\b",
      textRegexFlags: "i",
    },
    maxPasses: 40,
    maxDurationMs: HOME_FEED_SCRAPE_DEADLINE_MS,
    // LinkedIn removes its controls before the requested comments finish
    // rendering. Allow a short control-free settling window; the shared
    // maxDurationMs budget still caps the whole expansion pass.
    stall: 12,
    waitMs: 350,
    outputField: "comment_coverage",
  },
  id: {
    source: "attr",
    // Posts identify themselves with componentkey; native comments use their
    // replaceableComment id. Selecting comments individually keeps two visible
    // comments (and their media) from collapsing into one container row.
    name: ["componentkey", "id"],
    // Post rows keep only the token before FeedType_. Comment ids have no
    // FeedType_ suffix, so the end-of-string alternative preserves the full
    // native comment identity.
    regex: "^(?:expanded)?(.+?)(?=FeedType_|$)",
    group: 1,
  },
  requireFields: ["body"],
  fields: {
    body: { take: "text" },
    text_boxes: {
      // The body paragraphs LinkedIn renders as `expandable-text-box`, so the
      // stored text excludes the actor header, headline, time, Follow control
      // and counts that `body` carries. A post row contains its comment rows,
      // so the post branch skips boxes inside a comment. A comment row contains
      // its nested replies, so the comment branch skips boxes inside a deeper
      // comment row. objectAll keeps every post box: a repost with commentary
      // renders the sharer's box and then the original post's.
      selector:
        ':scope:not([id^="replaceableComment_"]) [data-testid="expandable-text-box"]:not([id^="replaceableComment_"] *), :scope[id^="replaceableComment_"] [data-testid="expandable-text-box"]:not(:scope [id^="replaceableComment_"] *)',
      take: "objectAll",
      parts: { text: { take: "text" } },
    },
    author: {
      // LinkedIn obfuscates the actor classes, so the old
      // .update-components-actor__* selectors no longer match. Best-effort:
      // grab the visible name span inside the actor's profile/company link
      // when present. When this misses, buildHomeFeedEvents falls back to
      // parsing the author out of the row body text.
      selector:
        'a[href*="/in/"] span[aria-hidden="true"], a[href*="/company/"] span[aria-hidden="true"]',
      take: "text",
      firstLine: true,
    },
    author_control_label: {
      // The post's own control-menu button supplies the preferred author signal
      // independently of profile-link order — see HomeFeedRow.
      selector: 'button[aria-label*="control menu for post by"]',
      take: "attr",
      attr: "aria-label",
    },
    post_url: {
      // Current cards expose neither a permalink anchor nor a post URN. Their
      // control menu still has LinkedIn's own "Copy link to post" action, but
      // the extension does not click clipboard-writing actions. `post_url` is
      // therefore best-effort/empty; `post_identity` below is the durable key.
      take: "clipboardAction",
      triggerSelector: 'button[aria-label*="control menu for post by"]',
      actionSelector: '[role="menuitem"]',
      actionTextRegex: "^Copy link(?: to post)?$",
      actionTextRegexFlags: "i",
      maxWaitMs: 1500,
    },
    post_identity: {
      // Readable commentary URNs and encoded comment-tool ids both carry the
      // durable post identity. parseRows decodes the latter before ingestion.
      selector: HOME_FEED_POST_IDENTITY_SELECTOR,
      take: "attr",
      attr: "id",
    },
    links: {
      // Every profile/company anchor with its accessible name, so
      // buildHomeFeedEvents can match the author/engager by NAME rather than by
      // fragile DOM position. `aria` reads the anchor's own or descendant
      // aria-label ("View <Name>'s profile"); `alt` covers the avatar img on
      // company links ("View company: <Name>").
      selector: 'a[href*="/in/"], a[href*="/company/"]',
      take: "objectAll",
      parts: {
        href: { take: "attr", attr: "href" },
        name: { take: "aria" },
        nameAlt: { take: "alt" },
      },
    },
    avatars: {
      // Profile photos and company logos sit inside the profile anchor, and
      // their alt repeats its accessible name, so buildHomeFeedEvents pairs a
      // photo with the author by NAME, the same way as `links`.
      selector:
        'a[href*="/in/"] img[src*="/profile-displayphoto"], a[href*="/company/"] img[src*="/company-logo"]',
      take: "objectAll",
      parts: {
        url: { take: "attr", attr: "src" },
        name: { take: "attr", attr: "alt" },
      },
    },
    post_media: {
      // Profile photos (plain, "open to work" framed, backgrounds) and company
      // logos are identities, not post attachments.
      // The final :not keeps media inside a nested visible comment off the post.
      selector:
        ':scope:not([id^="replaceableComment_"]) img[src*="media.licdn.com/dms/image/"]:not([src*="/profile-"]):not([src*="company-logo"]):not([id^="replaceableComment_"] img)',
      take: "objectAll",
      parts: {
        url: { take: "attr", attr: "src" },
        alt_text: { take: "attr", attr: "alt" },
      },
    },
    comment_media: {
      selector:
        ':scope[id^="replaceableComment_"] img[src*="media.licdn.com/dms/image/"]:not([src*="/profile-"]):not([src*="company-logo"])',
      take: "objectAll",
      parts: {
        url: { take: "attr", attr: "src" },
        alt_text: { take: "attr", attr: "alt" },
      },
    },
    parent_comment_identity: {
      // Replies are nested beneath their parent comment on the current feed.
      // Starting the closest lookup at parentElement keeps top-level comments
      // empty while recording the enclosing durable comment id for replies.
      closestSelector: '[id^="replaceableComment_urn:li:comment:"]',
      take: "attr",
      attr: "id",
    },
    // Engagement comes only from LinkedIn's dedicated social-count controls.
    // Keep both visible text and accessible-label variants because the current
    // feed uses both shapes across post types and experiments.
    //
    // Row scoping matters here: a post row CONTAINS its visible comment rows,
    // and `querySelector` returns the first match in DOCUMENT order across the
    // whole comma list, not the first branch that matches. So every branch that
    // is not already anchored to `.social-details-social-counts` (the post's own
    // block) carries `:not([id^="replaceableComment_"] *)`, which excludes
    // elements inside a nested comment. The reaction fields then add a leading
    // `:scope[id^="replaceableComment_"]` branch so a comment row reads its OWN
    // reactions: the current feed puts the count beside an "Open reactions
    // menu" button using obfuscated classes, while permalink pages still use a
    // comment social-bar class with an experiment suffix (`--cr`). The semantic
    // sibling branch covers the feed and the prefix class match covers the
    // permalink shape. Current post cards put their count block immediately
    // before the divider and action bar; those semantic siblings avoid the
    // obfuscated classes. Comment and repost counts stay post-only — a
    // comment's reply count is a different quantity.
    reaction_count_text: {
      selector:
        ':scope:not([id^="replaceableComment_"]) div:has(+ hr + div button[aria-label="Open reactions menu"]):not([id^="replaceableComment_"] *) > a:first-child, :scope[id^="replaceableComment_"] div:has(> button[aria-label="Open reactions menu"]) > :first-child, :scope[id^="replaceableComment_"] [class*="comments-comment-social-bar__reactions-count"], .social-details-social-counts__reactions-count, .social-details-social-counts__reactions',
      take: "text",
    },
    reaction_count_label: {
      selector:
        ':scope[id^="replaceableComment_"] [aria-label*=" reaction on " i], :scope[id^="replaceableComment_"] [aria-label*=" reactions on " i], .social-details-social-counts [aria-label*="reaction" i], [aria-label$=" reaction" i]:not([aria-label^="Reaction button state:" i]):not([id^="replaceableComment_"] *), [aria-label$=" reactions" i]:not([aria-label^="Reaction button state:" i]):not([id^="replaceableComment_"] *)',
      take: "attr",
      attr: "aria-label",
    },
    comment_count_text: {
      selector: HOME_FEED_COMMENT_COUNT_TEXT_SELECTOR,
      take: "text",
    },
    comment_count_label: {
      selector: HOME_FEED_COMMENT_COUNT_LABEL_SELECTOR,
      take: "attr",
      attr: "aria-label",
    },
    repost_count_text: {
      selector:
        ':scope:not([id^="replaceableComment_"]) div:has(+ hr + div button[aria-label="Open reactions menu"]):not([id^="replaceableComment_"] *) > div:last-child > a:last-child, .social-details-social-counts__reposts, .social-details-social-counts__reposts-count',
      take: "text",
    },
    repost_count_label: {
      selector:
        '.social-details-social-counts [aria-label*="repost" i], [aria-label$=" repost" i]:not([id^="replaceableComment_"] *), [aria-label$=" reposts" i]:not([id^="replaceableComment_"] *)',
      take: "attr",
      attr: "aria-label",
    },
  },
} as const;

/**
 * Profile activity lists render the same cards as the home feed under their own
 * FeedType, so they share its fields and identity parsing. Read only comments
 * already rendered on those pages, without expanding threads.
 */
const MY_ACTIVITY_LISTS = {
  posts: { path: "all", feedType: "FeedType_CREATOR_PROFILE_ALL_CONTENT_VIEW" },
  comments: { path: "comments", feedType: "FeedType_PROFILE_COMMENTS" },
} as const;

function myActivityScrapeConfig(feedType: string, maxScrolls: number) {
  const { expandRows: _expandRows, ...cardConfig } = HOME_FEED_SCRAPE_CONFIG;
  // post_url opens every card's control menu and waits for a copy-link item it
  // never uses; activity cards carry post_identity, so skip that per-row wait.
  const { post_url: _postUrl, ...fields } = cardConfig.fields;
  return {
    ...cardConfig,
    fields,
    rowSelector: `div[componentkey^="expanded"][componentkey*="${feedType}"], [id^="replaceableComment_urn:li:comment:"]`,
    scroll: { ...cardConfig.scroll, max: maxScrolls },
  };
}

/** UI prefixes on post cards, stripped before resolving the author's name. */
const MY_ACTIVITY_CHROME_PREFIXES = [
  /^Feed post(?:\s+|$)/i,
  /^Promote this post to reach people who matter to you\.\s*Boost\s*/i,
  /^This post type can['’]t be boosted\.\s*/i,
];

function stripMyActivityChrome(text: string): string {
  let out = text.trim();
  for (const prefix of MY_ACTIVITY_CHROME_PREFIXES) {
    out = out.replace(prefix, "");
  }
  return out;
}

function linkedInProfileSlugFromUrl(
  url: string | undefined
): string | undefined {
  const match = url?.match(/linkedin\.com\/in\/([^/?#]+)/i);
  const slug = match?.[1] ? decodeURIComponent(match[1]) : undefined;
  return slug && slug.toLowerCase() !== "me" ? slug : undefined;
}

async function readMyLinkedInActivity(
  ctx: ActionContext
): Promise<ActionResult> {
  const requested = Array.isArray(ctx.input.kinds)
    ? ctx.input.kinds.filter(
        (kind): kind is keyof typeof MY_ACTIVITY_LISTS =>
          kind === "posts" || kind === "comments"
      )
    : [];
  const kinds =
    requested.length > 0 ? requested : (["posts", "comments"] as const);
  const rawScrolls = Number(ctx.input.max_scrolls ?? 3);
  const maxScrolls = Number.isFinite(rawScrolls)
    ? Math.min(10, Math.max(1, Math.trunc(rawScrolls)))
    : 3;
  const dispatcher = requireBrowser(ctx);

  // Resolve the /in/me/ redirect before constructing canonical activity URLs.
  const profile = await extensionDomScrape<Record<string, unknown>>({
    dispatcher,
    url: "https://www.linkedin.com/in/me/",
    config: {
      rowSelector: "main",
      requireFields: [],
      fields: {},
      loggedOutWhen: HOME_FEED_SCRAPE_CONFIG.loggedOutWhen,
    },
    parseRows: (rows) => rows,
    allowedOrigins: LINKEDIN_ALLOWED_ORIGINS,
    // One action run reads several pages; a run-scoped scratch tab is released
    // after each scrape, so reuse LinkedIn's anchor tab across these reads.
    persistent: true,
  });
  if (!profile.loggedIn) return linkedInLoggedOutResult();
  const slug = linkedInProfileSlugFromUrl(profile.landedUrl);
  // Author slugs are stored in normalizeLinkedInSlug's canonical form (still
  // percent-encoded), so ownership compares against that form, not `slug`.
  const memberSlug = normalizeLinkedInSlug(profile.landedUrl);
  if (!slug || !memberSlug) {
    return {
      success: false,
      error: `Could not resolve the signed-in LinkedIn profile from ${JSON.stringify(profile.landedUrl ?? null)}.`,
    };
  }

  const items: Array<Record<string, unknown>> = [];
  for (const kind of kinds) {
    const list = MY_ACTIVITY_LISTS[kind];
    const { items: rows, loggedIn } = await extensionDomScrape<HomeFeedRow>({
      dispatcher,
      url: `https://www.linkedin.com/in/${encodeURIComponent(slug)}/recent-activity/${list.path}/`,
      config: myActivityScrapeConfig(list.feedType, maxScrolls),
      parseRows: (raw) =>
        (raw as HomeFeedRow[]).map((row) => ({
          ...row,
          body: parseHomeFeedCommentIdentity(row.id)
            ? row.body
            : stripMyActivityChrome(row.body ?? ""),
          post_identity: decodeHomeFeedPostIdentity(row.post_identity),
        })),
      allowedOrigins: LINKEDIN_ALLOWED_ORIGINS,
      persistent: true,
    });
    if (!loggedIn) return linkedInLoggedOutResult();
    for (const event of buildHomeFeedEvents(rows, new Date())) {
      const metadata = (event.metadata ?? {}) as Record<string, unknown>;
      const authorSlug = metadata.author_linkedin_slug;
      items.push({
        list: kind,
        type: event.origin_type,
        id: event.origin_id,
        ...(event.origin_parent_id
          ? { parent_id: event.origin_parent_id }
          : {}),
        is_mine: authorSlug === memberSlug,
        author: event.author_name ?? null,
        text: event.payload_text ?? "",
        url: event.source_url ?? null,
        ...(typeof metadata.parent_author === "string"
          ? { parent_author: metadata.parent_author }
          : {}),
      });
    }
  }

  return {
    success: true,
    output: { profile_slug: slug, count: items.length, items },
  };
}

/**
 * Live home-feed read for virtual timelines: scrapes the same cards the
 * home_feed sync persists, but returns them without storing any events.
 * Skips short-URL resolution and reports unaddressable posts as skipped:
 * the flagger can only stage drafts for posts with a durable URL.
 */
async function readHomeFeed(ctx: ActionContext): Promise<ActionResult> {
  const rawScrolls = Number(ctx.input.max_scrolls ?? 6);
  const maxScrolls = Number.isFinite(rawScrolls)
    ? Math.min(10, Math.max(1, Math.trunc(rawScrolls)))
    : 6;
  const dispatcher = requireBrowser(ctx);
  // Timeline reads prioritize more posts. Expanding a busy comment thread
  // spends the shared expansion deadline before the scraper can paginate.
  // Already-rendered comments remain readable through the same row selector.
  const { expandRows: _expandRows, ...timelineConfig } =
    HOME_FEED_SCRAPE_CONFIG;
  const { items: rows, loggedIn } = await extensionDomScrape<HomeFeedRow>({
    dispatcher,
    url: LINKEDIN_HOME_URL,
    config: {
      ...timelineConfig,
      scroll: { ...timelineConfig.scroll, max: maxScrolls },
    },
    parseRows: (raw) =>
      (raw as HomeFeedRow[]).map((row) => ({
        ...row,
        post_identity: decodeHomeFeedPostIdentity(row.post_identity),
      })),
    allowedOrigins: LINKEDIN_ALLOWED_ORIGINS,
    // A hidden warm tab can retain only the initial batch. The default scrape
    // window gives LinkedIn a fresh rendering surface and closes after reading.
    persistent: false,
  });
  if (!loggedIn) return linkedInLoggedOutResult();
  const items: Array<Record<string, unknown>> = [];
  // Count only emitted events without a URL: unresolved scrape rows may
  // never become events (dropped as noise), so counting rows would inflate
  // the number. The flagger can only stage drafts for addressable posts.
  let skipped = 0;
  for (const event of buildHomeFeedEvents(rows, new Date())) {
    if (!event.source_url) {
      skipped += 1;
      continue;
    }
    items.push({
      type: event.origin_type,
      id: event.origin_id,
      ...(event.origin_parent_id ? { parent_id: event.origin_parent_id } : {}),
      author: event.author_name ?? null,
      text: event.payload_text ?? "",
      url: event.source_url,
    });
  }
  return {
    success: true,
    output: { count: items.length, skipped, items },
  };
}

const SEARCH_POSTS_PAGE_SIZE = 10;
const SEARCH_POSTS_FEED_TYPE = "FeedType_FLAGSHIP_SEARCH";
/** "now", "3m", "2h", "5d", "1w", "3mo", "1yr", optionally "• Edited". */
const POSTED_TIME_RE = /^(?:now|\d+\s?(?:s|m|h|d|w|mo|y|yr)s?)(?:\s*•.*)?$/i;

type SearchPostRow = HomeFeedRow & {
  lines?: Array<{ t?: string }>;
  action_reactions?: string;
  action_comments?: string;
  action_reposts?: string;
  author_badge?: string;
  body_links?: Array<{ h?: string }>;
  mentions?: Array<{ h?: string; t?: string }>;
  body_html?: string;
  video?: string;
};

/** Search cards print counts inside the action buttons ("\u200b" when none). */
function searchActionCount(raw: string | undefined): number {
  return parseLinkedInCompactCount((raw ?? "").replace(/\u200b/g, ""));
}

/**
 * LinkedIn activity, share and ugcPost ids carry their creation time in the
 * top 41 bits (milliseconds since the Unix epoch).
 */
export function linkedInPostedAt(postUrl: string): string | null {
  const id = postUrl.match(/urn:li:(?:activity|share|ugcPost):(\d{16,20})/)?.[1];
  if (!id) return null;
  const ms = Number(BigInt(id) >> 22n);
  return ms > Date.UTC(2003, 0, 1) && ms < Date.now() + 86_400_000
    ? new Date(ms).toISOString()
    : null;
}

// The body paragraph is the card's direct <p> after the "Feed post" heading;
// the author header's paragraphs live inside nested divs.
const SEARCH_POST_BODY = "h2 ~ p[componentkey]";
const SEARCH_POST_DEGREE_RE = /^[·•]\s*(1st|2nd|3rd)\+?$/i;

type SearchPostCard = {
  posted: string;
  edited: boolean;
  headline: string | null;
  degree: string | null;
  verified: boolean;
  premium: boolean;
  body?: string;
  reactions: number;
  comments: number;
  reposts: number;
  links: HomeFeedLink[];
  body_links: string[];
  mentions: Array<{ name: string; url: string }>;
  media: Array<Record<string, unknown>>;
};

function searchPostCard(
  row: SearchPostRow,
  lines: string[],
  timeIndex: number
): SearchPostCard {
  const degreeIndex = lines.findIndex((line) =>
    SEARCH_POST_DEGREE_RE.test(line)
  );
  // Between the name (or degree badge) and the posted time: the headline,
  // a follower count, or a creator's "Visit my website" link.
  const header = lines.slice(degreeIndex >= 0 ? degreeIndex + 1 : 1, timeIndex);
  const headline = header.find(
    (line) => line !== "Visit my website" && !/\bfollowers?$/i.test(line)
  );
  const badge = (row.author_badge ?? "").trim();
  const mentions = new Map<string, { name: string; url: string }>();
  for (const mention of row.mentions ?? []) {
    const url = normalizeLinkedInEntityUrl(mention.h ?? "");
    const name = (mention.t ?? "").replace(/\s+/g, " ").trim();
    if (url && name && !mentions.has(url)) mentions.set(url, { name, url });
  }
  const bodyLine =
    lines[timeIndex + 1] === undefined
      ? undefined
      : stripMore(lines[timeIndex + 1]);
  const bodyLinks = [
    ...new Set(
      (row.body_links ?? [])
        .map((link) => decodeLinkedInRedirect(link.h ?? ""))
        .filter((url): url is string => Boolean(url))
    ),
  ];
  return {
    posted: lines[timeIndex].replace(/\s*•.*$/, ""),
    edited: /\bEdited\b/i.test(lines[timeIndex]),
    headline: headline ?? null,
    degree:
      lines[degreeIndex]?.match(SEARCH_POST_DEGREE_RE)?.[1]?.toLowerCase() ??
      null,
    verified: /\bVerified\b/.test(badge),
    premium: /\bPremium\b/.test(badge),
    body:
      bodyLine === undefined
        ? undefined
        : withLineBreaks(bodyLine, row.body_html),
    reactions: searchActionCount(row.action_reactions),
    comments: searchActionCount(row.action_comments),
    reposts: searchActionCount(row.action_reposts),
    links: row.links ?? [],
    body_links: bodyLinks,
    mentions: [...mentions.values()],
    media: searchPostMedia(row),
  };
}

/** Images, plus a video entry whose cover frame is its thumbnail. */
function searchPostMedia(row: SearchPostRow): Array<Record<string, unknown>> {
  const images = normalizeHomeFeedMedia(row.post_media);
  if (!row.video) return images;
  const cover = images.find((image) =>
    String(image.url).includes("/videocover-")
  );
  return [
    ...images.filter((image) => image !== cover),
    { kind: "video", thumbnail_url: cover?.url ?? null },
  ];
}

/** A mention's /in/, /company/ or /showcase/ link, without tracking params. */
function normalizeLinkedInEntityUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href, "https://www.linkedin.com");
  } catch {
    return null;
  }
  const host = url.hostname;
  const match = url.pathname.match(/^\/(in|company|showcase|school)\/([^/]+)/);
  return (host === "linkedin.com" || host.endsWith(".linkedin.com")) && match
    ? `https://www.linkedin.com/${match[1]}/${match[2]}/`
    : null;
}

/**
 * Content search renders the same post cards as the home feed under its own
 * FeedType. LinkedIn ignores `page` on this surface and loads results by
 * infinite scroll, so page N scrolls until N pages of posts have rendered.
 */
async function searchLinkedInPosts(ctx: ActionContext): Promise<ActionResult> {
  return runLinkedInReadAction(ctx, (input) => {
    const keywords = requireLinkedInText(input, "keywords");
    const sort = input.sort ?? "relevant";
    if (sort !== "relevant" && sort !== "recent")
      throw new LinkedInInputError('sort must be "relevant" or "recent"');
    const page = readSearchPage(input);
    return async (dispatcher) => {
      const params = new URLSearchParams({
        keywords,
        origin: "GLOBAL_SEARCH_HEADER",
        sortBy: JSON.stringify([
          sort === "recent" ? "date_posted" : "relevance",
        ]),
      });
      const url = `https://www.linkedin.com/search/results/content/?${params}`;
      // Each scroll loads about three more results; stall ends it early
      // once LinkedIn has no more.
      const baseConfig = myActivityScrapeConfig(
        SEARCH_POSTS_FEED_TYPE,
        page * 4 + 1
      );
      const { items: rows, loggedIn } = await extensionDomScrape<SearchPostRow>(
        {
          dispatcher,
          url,
          config: {
            ...baseConfig,
            // Search results carry no inline comment rows worth reading.
            rowSelector: `div[componentkey^="expanded"][componentkey*="${SEARCH_POSTS_FEED_TYPE}"]`,
            fields: {
              ...baseConfig.fields,
              lines: {
                selector: "p",
                take: "objectAll",
                parts: { t: { take: "text" } },
              },
              action_reactions: {
                selector: '[aria-label^="Reaction button state:"]',
                take: "text",
              },
              action_comments: {
                selector: '[aria-label="Comment"]',
                take: "text",
              },
              action_reposts: {
                selector: 'button[aria-label="Repost"]',
                take: "text",
              },
              // "Name Verified Profile 3rd+" / "Name Premium Profile 2nd".
              author_badge: {
                selector:
                  'a[href*="/in/"] div[aria-label], a[href*="/company/"] div[aria-label]',
                take: "attr",
                attr: "aria-label",
              },
              body_links: {
                selector: `${SEARCH_POST_BODY} a[href*="/safety/go"]`,
                take: "objectAll",
                parts: { h: { take: "attr", attr: "href" } },
              },
              mentions: {
                selector: `${SEARCH_POST_BODY} a[href*="/in/"], ${SEARCH_POST_BODY} a[href*="/company/"], ${SEARCH_POST_BODY} a[href*="/showcase/"]`,
                take: "objectAll",
                parts: {
                  h: { take: "attr", attr: "href" },
                  t: { take: "text" },
                },
              },
              body_html: { selector: SEARCH_POST_BODY, take: "html" },
              video: {
                selector: '[aria-label="Video Player"]',
                take: "attr",
                attr: "aria-label",
              },
            },
          },
          parseRows: (raw) =>
            (raw as SearchPostRow[]).map((row) => ({
              ...row,
              body: stripMyActivityChrome(row.body ?? ""),
              post_identity: decodeHomeFeedPostIdentity(row.post_identity),
            })),
          allowedOrigins: LINKEDIN_ALLOWED_ORIGINS,
          persistent: false,
          // Results load only while Chrome draws the page; a window behind
          // others stalled at 3 of 10 posts.
          focus: true,
        }
      );
      if (!loggedIn) return null;
      // Card paragraphs run author, degree, headline, posted time, then the
      // commentary; link previews and dialog chrome follow it.
      const cards = new Map<string, SearchPostCard>();
      for (const row of rows) {
        const postUrl = normalizeLinkedInPostUrl(row.post_identity ?? "");
        const lines = (row.lines ?? []).map((line) =>
          (line?.t ?? "").replace(/\s+/g, " ").trim()
        );
        const timeIndex = lines.findIndex((line) => POSTED_TIME_RE.test(line));
        if (!postUrl || timeIndex < 0 || cards.has(postUrl)) continue;
        cards.set(postUrl, searchPostCard(row, lines, timeIndex));
      }
      const posts = buildHomeFeedEvents(rows, new Date())
        .filter((event) => event.origin_type === "post" && event.source_url)
        .slice(
          (page - 1) * SEARCH_POSTS_PAGE_SIZE,
          page * SEARCH_POSTS_PAGE_SIZE
        )
        .map((event) => {
          const postUrl = event.source_url ?? "";
          const metadata = (event.metadata ?? {}) as Record<string, unknown>;
          const card = cards.get(postUrl);
          const counter = (key: "reactions" | "comments" | "reposts") =>
            Math.max(
              typeof metadata[key] === "number" ? metadata[key] : 0,
              card?.[key] ?? 0
            );
          const author = event.author_name ?? null;
          // Search cards label some author links "View <Name>’ profile",
          // which the feed's name matcher does not pair with the author.
          const authorSlug =
            author &&
            !metadata.author_profile_url &&
            !metadata.author_company_url
              ? card?.links
                  .filter((link) => link.name?.includes(author))
                  .map((link) => normalizeLinkedInSlug(link.href))
                  .find(Boolean)
              : undefined;
          const profileUrl =
            typeof metadata.author_profile_url === "string"
              ? metadata.author_profile_url
              : authorSlug
                ? `https://www.linkedin.com/in/${authorSlug}`
                : null;
          const body = card?.body ?? event.payload_text ?? "";
          return {
            post_url: postUrl,
            posted_at: linkedInPostedAt(postUrl),
            posted_time: card?.posted ?? null,
            edited: card?.edited ?? false,
            author: {
              name: author,
              headline: card?.headline ?? null,
              profile_url: profileUrl,
              company_url:
                typeof metadata.author_company_url === "string"
                  ? metadata.author_company_url
                  : null,
              degree: card?.degree ?? null,
              verified: card?.verified ?? false,
              premium: card?.premium ?? false,
            },
            body,
            hashtags: [
              ...new Set(body.match(/#[\p{L}\p{N}_]+/gu) ?? []),
            ],
            mentions: card?.mentions ?? [],
            links: card?.body_links ?? [],
            media: card?.media ?? [],
            reactions: counter("reactions"),
            comments: counter("comments"),
            reposts: counter("reposts"),
          };
        });
      return { page, sort, search_url: url, count: posts.length, posts };
    };
  });
}

/**
 * Best-effort author extraction from a home-feed row's body text. Social
 * context appears before the post author in two shapes: actor banners name an
 * engaging member ("X likes this", "X commented", "X reposted this") and
 * actor-less banners are platform labels with no member ("Recommended for
 * you", "Voices worth following"). Stacked context can contain more than one
 * actor banner; the author follows the last one.
 */
const HOME_FEED_ACTOR_BANNER_RE =
  /\b(?:(?:likes?|loves?|celebrates?|supports?) this|finds? this (?:insightful|funny)|commented(?: on this)?|reposted this)\s*/gi;
const HOME_FEED_ACTORLESS_BANNER_RE =
  /^(?:recommended for you|voices worth following)\s+/i;

/** Normalize a matched actor-banner to a stable engagement verb. */
function normalizeSocialAction(banner: string): string {
  const b = banner.toLowerCase();
  if (b.includes("comment")) return "comment";
  if (b.includes("repost")) return "repost";
  if (b.includes("insightful")) return "insightful";
  if (b.includes("funny")) return "funny";
  if (b.includes("love")) return "love";
  if (b.includes("celebrate")) return "celebrate";
  if (b.includes("support")) return "support";
  return "like";
}

type HomeFeedBanner =
  | { kind: "actor"; actor: string; action: string }
  | { kind: "actorless" };

/** Strip relative-time tokens, fused CTAs, and leading emoji from a name. */
function cleanHomeFeedDisplayName(raw: string): string {
  let name = raw.trim();
  // A repost segment puts a relative-time token (e.g. "17h") right after the
  // original poster's name and before the marker — strip it so we keep just
  // the name.
  name = name.replace(/\s+\d+\s*[smhdwy]o?$/i, "").trim();
  // Feed cards sometimes fuse UI chrome into the name after a repost /
  // company author: "Sim Visit website", "Acme View job".
  name = name
    .replace(
      /\s+(?:Visit website|View (?:job|page|profile)|Apply now|Register now|Sign up)$/i,
      ""
    )
    .trim();
  // Leading emoji / symbol decorations on display names (e.g. "🦔 james").
  name = name.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  return name.slice(0, 60);
}

function parseHomeFeedAuthorDetails(body: string): {
  author: string;
  banner: HomeFeedBanner | null;
} {
  if (!body) return { author: "", banner: null };
  const text = body.replace(/^feed post\s+/i, "").trim();

  // Limit banner matching to the row header so post content cannot be mistaken
  // for social context.
  const sepIdx = text.indexOf(" • ");
  if (sepIdx === -1) {
    // Expanded-post cards can use "<Name> Author <headline>" without a degree
    // marker. Resolve that bounded prefix before scanning for banner phrases
    // so words in the post content cannot affect attribution.
    const badge = text.match(/^(.{1,60}?)\s+Author\b/);
    return {
      author: badge ? cleanHomeFeedDisplayName(badge[1]) : "",
      banner: null,
    };
  }
  let header = text.slice(0, sepIdx).trim();

  let banner: HomeFeedBanner | null = null;
  const actorless = header.match(HOME_FEED_ACTORLESS_BANNER_RE);
  if (actorless) {
    header = header.slice(actorless[0].length).trim();
    banner = { kind: "actorless" };
  }

  const matches = [...header.matchAll(HOME_FEED_ACTOR_BANNER_RE)];
  if (matches.length > 0) {
    const first = matches[0];
    const last = matches[matches.length - 1];
    const actorGroup = header.slice(0, first.index).trim();
    const pluralActors = actorGroup.match(/^(.*?)\s+and\s+\d+\s+others?$/i);
    // "A and 3 others" / "A, B and 22 others" use A's profile link. Preserve
    // commas in a single member's display name (for example, "A, MBA").
    const actor = cleanHomeFeedDisplayName(
      pluralActors ? pluralActors[1].split(",")[0] : actorGroup
    );
    banner = {
      kind: "actor",
      actor: actor.slice(0, 60),
      action: normalizeSocialAction(first[0]),
    };
    header = header.slice(last.index + last[0].length).trim();
  }

  let name = header;
  // A "<Name> Premium Profile <degree> <Name>" badge row repeats the name —
  // keep only the leading one.
  const premiumIdx = name.indexOf(" Premium Profile");
  if (premiumIdx !== -1) name = name.slice(0, premiumIdx);
  return { author: cleanHomeFeedDisplayName(name), banner };
}

export function parseHomeFeedAuthor(body: string): string {
  return parseHomeFeedAuthorDetails(body).author;
}

/**
 * Pull the post author's name out of the control-menu aria-label
 * ("Open control menu for post by <Author>"). Returns "" when the field is
 * missing (older cards / extensions) so callers fall back to the body parse.
 */
function parseAuthorControlLabel(label?: string): string {
  if (!label) return "";
  const m = label.match(/control menu for post by\s+(.+)$/i);
  return m ? cleanHomeFeedDisplayName(m[1]) : "";
}

/** A comparison key that ignores case, accents, and punctuation. */
function nameKey(name: string): string {
  return cleanHomeFeedDisplayName(name)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N} ]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The accessible name LinkedIn renders on a profile/company anchor. */
function linkDisplayName(link: HomeFeedLink): string {
  const raw = link.name || "";
  // "View <Name>'s profile" / "View <Name>'s graphic" (person avatars) and
  // "View company: <Name>" (company avatars).
  const person = raw.match(/^View\s+(.+?)['’]s\s+(?:profile|graphic)/i);
  if (person) return cleanHomeFeedDisplayName(person[1]);
  const company = raw.match(/^View company:\s+(.+)$/i);
  if (company) return cleanHomeFeedDisplayName(company[1]);
  return cleanHomeFeedDisplayName(raw);
}

/**
 * Coerce the extension's `links` field into HomeFeedLink[]. The objectAll scrape
 * emits `{href, name, nameAlt}` per anchor (name = aria-label, nameAlt = img
 * alt); coalesce them into one accessible name. Guards a non-array value so a
 * malformed/absent field yields no links rather than a crash.
 */
function normalizeHomeFeedLinks(raw: unknown): HomeFeedLink[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((l) => {
    const link = (l ?? {}) as {
      href?: string;
      name?: string;
      nameAlt?: string;
    };
    return { href: link.href, name: link.name || link.nameAlt || "" };
  });
}

/**
 * Whether the paired extension understood the `objectAll` scrape take. A build
 * that predates it ignores the take and returns the field as plain text, so
 * `row.links` arrives as a string rather than an array. Attribution still
 * degrades gracefully (events emit with author names, just no slugs), but the
 * caller surfaces this so a stale extension is observable rather than silent.
 * A card with genuinely no profile links yields `[]`, which is indistinguishable
 * from support — so support is inferred from ANY row producing an array.
 */
export function homeFeedObjectAllSupported(rows: HomeFeedRow[]): boolean {
  const withLinks = rows.filter((r) => r?.links !== undefined);
  if (withLinks.length === 0) return true; // no evidence either way — assume ok
  return withLinks.some((r) => Array.isArray(r.links));
}

function companyPageUrl(slug: string): string {
  return `https://www.linkedin.com/company/${slug}`;
}

/** Whether an href points at a `/company/` page rather than a member. */
function isCompanyHref(href?: string): boolean {
  return /\/company\//i.test(href ?? "");
}

/**
 * Resolve a member's `/in/<slug>` from the card's anchors by matching a target
 * display name to the anchor's accessible name. Matching by NAME (not DOM
 * position) makes attribution robust to link count and order.
 *
 * Attribution requires the name to resolve UNAMBIGUOUSLY to one member. It
 * returns undefined when:
 *  - a company anchor shares the name (the target is that company, e.g. a
 *    company author whose name also appears on a person mention), or
 *  - more than one distinct member slug matches the name.
 * This prevents a same-named person mention from being promoted to author when
 * the real author is a company or a different same-named person.
 */
function resolveMemberSlug(
  links: HomeFeedLink[],
  targetName: string
): string | undefined {
  const target = nameKey(targetName);
  if (!target) return undefined;
  const memberSlugs = new Set<string>();
  let companyMatch = false;
  for (const link of links) {
    if (nameKey(linkDisplayName(link)) !== target) continue;
    const slug = normalizeLinkedInSlug(link.href);
    if (slug) memberSlugs.add(slug);
    else if (isCompanyHref(link.href)) companyMatch = true;
  }
  if (companyMatch || memberSlugs.size !== 1) return undefined;
  return [...memberSlugs][0];
}

/**
 * The profile photo whose alt names `targetName`. Callers only ask once the
 * author's profile anchor resolved unambiguously, and two different photos
 * under one name still leave the author without one rather than guessed. Only
 * LinkedIn's own image CDN is accepted, since the URL is rendered as an image.
 */
function resolveAvatarUrl(
  avatars: unknown,
  targetName: string
): string | undefined {
  const target = nameKey(targetName);
  if (!target || !Array.isArray(avatars)) return undefined;
  const urls = new Set<string>();
  for (const raw of avatars) {
    const avatar = (raw ?? {}) as HomeFeedAvatar;
    if (!avatar.url) continue;
    if (nameKey(linkDisplayName({ name: avatar.name })) !== target) continue;
    let url: URL;
    try {
      url = new URL(avatar.url);
    } catch {
      continue;
    }
    if (url.protocol === "https:" && url.hostname === "media.licdn.com")
      urls.add(url.href);
  }
  return urls.size === 1 ? [...urls][0] : undefined;
}

/**
 * Resolve a company author's `/company/<slug>` the same way: the target name
 * must match exactly one company page and no member, so a same-named person
 * (or two same-named pages) leaves the author unattributed rather than guessed.
 */
function resolveCompanySlug(
  links: HomeFeedLink[],
  targetName: string
): string | undefined {
  const target = nameKey(targetName);
  if (!target) return undefined;
  const companySlugs = new Set<string>();
  let memberMatch = false;
  for (const link of links) {
    if (nameKey(linkDisplayName(link)) !== target) continue;
    if (normalizeLinkedInSlug(link.href)) {
      memberMatch = true;
      continue;
    }
    const slug = normalizeLinkedInCompanySlug(link.href);
    if (slug) companySlugs.add(slug);
  }
  if (memberMatch || companySlugs.size !== 1) return undefined;
  return [...companySlugs][0];
}

/**
 * The home feed mixes in ads, suggestions, and non-post noise. These never
 * become useful events, so drop them before emitting. Heuristic by necessity —
 * the home feed has no structured "is this an ad" field over the content-script
 * scrape.
 */
export function isHomeFeedNoise(
  body: string,
  signals: {
    authorControlLabel?: string;
    hasDurableIdentity?: boolean;
  } = {}
): boolean {
  if (!body || body.trim().length < 30) return true;
  if (/\bPromoted\b/i.test(body.slice(0, 130))) return true;
  if (/\bSuggested\b/i.test(body.slice(0, 30))) return true;
  // Current feed modules use the same outer componentkey shape and "Feed post"
  // prefix as posts, but have neither a post control nor an author/time header.
  // Real member/company cards expose at least one of those signals. Keeping the
  // header fallback makes a broken control-menu selector fail the durable-id
  // health check instead of silently dropping genuine posts.
  const text = body.replace(/^feed post\s+/i, "").trim();
  const hasMemberHeader = text.includes(" • ") || /^\S.+\s+Author\b/.test(text);
  const hasPostControl = Boolean(
    parseAuthorControlLabel(signals.authorControlLabel)
  );
  return !hasMemberHeader && !hasPostControl && !signals.hasDurableIdentity;
}

interface HomeFeedEngagement {
  reactions?: number;
  comments?: number;
  reposts?: number;
}

interface HomeFeedCommentIdentity {
  urn: string;
  parentNamespace: ReturnType<typeof linkedInUrnNamespace>;
  parentId: string;
  commentId: string;
}

interface HomeFeedRowContext {
  author: string;
  authorSlug?: string;
  /** Set when the row's author is a company page rather than a member. */
  authorCompanySlug?: string;
  postUrl?: string;
  metadata: Record<string, unknown>;
}

function homeFeedPostIdentityKey(
  row: HomeFeedRow,
  context: HomeFeedRowContext
): string | undefined {
  for (const raw of [context.postUrl, row.post_identity]) {
    if (!raw) continue;
    const match = raw.match(
      /(?:(shareId|ugcPostId)=|urn:li:(activity|share|ugcPost):)(\d{6,})|urn:li:(groupPost):(\d+-\d{6,})/i
    );
    if (!match) continue;
    return `${linkedInUrnNamespace(match[1] ?? match[2] ?? match[4] ?? "")}:${match[3] ?? match[5]}`;
  }
  return undefined;
}

function homeFeedPostOriginId(identityKey: string): string {
  return `li_home_${identityKey.replace(":", "_")}`;
}

function parseHomeFeedCommentIdentity(
  raw: string | undefined
): HomeFeedCommentIdentity | undefined {
  if (!raw) return undefined;
  // Normalize both parent forms so the same comment has one canonical URN.
  const match = raw.match(
    /urn:li:comment:\((?:urn:li:)?(activity|share|ugcPost):(\d+),(\d+)\)/i
  );
  if (!match) return undefined;
  const parentNamespace = linkedInUrnNamespace(match[1]);
  return {
    urn: `urn:li:comment:(urn:li:${parentNamespace}:${match[2]},${match[3]})`,
    parentNamespace,
    parentId: match[2],
    commentId: match[3],
  };
}

function parseLinkedInCompactCount(raw: string): number {
  const match = raw.trim().match(/^(\d[\d,.]*)(?:\s*([kmb]))?$/i);
  if (!match) return 0;
  const base = Number(match[1].replace(/,/g, ""));
  if (!Number.isFinite(base)) return 0;
  const multiplier =
    match[2]?.toLowerCase() === "b"
      ? 1_000_000_000
      : match[2]?.toLowerCase() === "m"
        ? 1_000_000
        : match[2]?.toLowerCase() === "k"
          ? 1_000
          : 1;
  return Math.round(base * multiplier);
}

function maxHomeFeedCounter(
  ...values: Array<string | undefined>
): number | undefined {
  let max = 0;
  for (const value of values) {
    if (!value) continue;
    for (const match of value.matchAll(/\b(\d[\d,.]*(?:\s*[kmb])?)\b/gi)) {
      max = Math.max(max, parseLinkedInCompactCount(match[1]));
    }
  }
  return max > 0 ? max : undefined;
}

function homeFeedReactionCount(row: HomeFeedRow): number | undefined {
  for (const value of [row.reaction_count_text, row.reaction_count_label]) {
    const others = value?.match(
      /\band\s+(\d[\d,.]*(?:\s*[kmb])?)\s+others?\s+reacted\b/i
    );
    if (others) return parseLinkedInCompactCount(others[1]) + 1;
  }

  const explicitTotal = maxHomeFeedCounter(row.reaction_count_text);
  if (explicitTotal !== undefined) return explicitTotal;

  const label = row.reaction_count_label;
  if (!label) return undefined;
  return maxHomeFeedCounter(label);
}

export function parseHomeFeedEngagement(row: HomeFeedRow): HomeFeedEngagement {
  return {
    reactions: homeFeedReactionCount(row),
    comments: maxHomeFeedCounter(
      row.comment_count_text,
      row.comment_count_label
    ),
    reposts: maxHomeFeedCounter(row.repost_count_text, row.repost_count_label),
  };
}

interface HomeFeedCommentCoverageSummary {
  threads: number;
  expected: number;
  collected: number;
  incomplete: number;
  unsupported: number;
  timedOut: number;
  details: string[];
}

/**
 * Prove completeness from the browser runtime's per-post expansion result.
 * The independently parsed LinkedIn counter is authoritative: a stale runtime
 * that omits coverage, or an expansion selector that reads a different count,
 * fails closed instead of silently persisting a visible-only comment subset.
 */
function summarizeHomeFeedCommentCoverage(
  rows: HomeFeedRow[]
): HomeFeedCommentCoverageSummary {
  const byPost = new Map<
    string,
    { advertised: number; coverage?: HomeFeedCommentCoverage }
  >();
  for (const row of rows) {
    if (!row?.id || parseHomeFeedCommentIdentity(row.id)) continue;
    const advertised = parseHomeFeedEngagement(row).comments ?? 0;
    const expected = Math.max(advertised, row.comment_coverage?.expected ?? 0);
    if (expected <= 0) continue;
    const context = buildHomeFeedRowContext(row);
    if (isHomeFeedRowNoise(row, context)) continue;
    const identityKey = homeFeedPostIdentityKey(row, context);
    if (!identityKey) continue;
    const existing = byPost.get(identityKey);
    if (!existing || (!existing.coverage && row.comment_coverage)) {
      byPost.set(identityKey, {
        advertised: expected,
        ...(row.comment_coverage ? { coverage: row.comment_coverage } : {}),
      });
    }
  }

  let expected = 0;
  let collected = 0;
  let incomplete = 0;
  let unsupported = 0;
  let timedOut = 0;
  const details: string[] = [];
  for (const thread of byPost.values()) {
    expected += thread.advertised;
    if (!thread.coverage) {
      unsupported++;
      incomplete++;
      details.push(`${thread.advertised}/unknown/unknown`);
      continue;
    }
    collected += Math.min(thread.coverage.collected, thread.advertised);
    if (
      !thread.coverage.complete ||
      thread.coverage.expected !== thread.advertised ||
      thread.coverage.collected < thread.advertised
    ) {
      incomplete++;
      if (thread.coverage.timedOut) timedOut++;
      details.push(
        `${thread.advertised}/${thread.coverage.expected}/${thread.coverage.collected}`
      );
    }
  }
  return {
    threads: byPost.size,
    expected,
    collected,
    incomplete,
    unsupported,
    timedOut,
    details,
  };
}

function homeFeedEngagementMetadata(
  counts: HomeFeedEngagement
): Record<string, number> {
  return {
    ...(counts.reactions ? { reactions: counts.reactions } : {}),
    ...(counts.comments ? { comments: counts.comments } : {}),
    ...(counts.reposts ? { reposts: counts.reposts } : {}),
  };
}

function homeFeedEngagementScore(counts: HomeFeedEngagement): number {
  return Math.min(
    (counts.reactions ?? 0) +
      (counts.comments ?? 0) * 2 +
      (counts.reposts ?? 0) * 3,
    100
  );
}

function normalizeHomeFeedMedia(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const attachments: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as HomeFeedMedia;
    if (!candidate.url) continue;
    let url: URL;
    try {
      url = new URL(candidate.url, "https://www.linkedin.com");
    } catch {
      continue;
    }
    if (
      url.protocol !== "https:" ||
      !(
        url.hostname === "media.licdn.com" ||
        url.hostname.endsWith(".licdn.com")
      ) ||
      /\/(?:profile-|company-logo)/i.test(url.pathname) ||
      seen.has(url.href)
    ) {
      continue;
    }
    seen.add(url.href);
    const altText = candidate.alt_text?.trim();
    attachments.push({
      kind: "image",
      url: url.href,
      ...(altText ? { alt_text: altText } : {}),
    });
  }
  return attachments;
}

function buildHomeFeedRowContext(row: HomeFeedRow): HomeFeedRowContext {
  const parsedAuthor = parseHomeFeedAuthorDetails(row.body ?? "");
  const domAuthor = cleanHomeFeedDisplayName(
    (row.author ?? "").trim().split(" • ")[0] ?? ""
  );
  const actorBanner =
    parsedAuthor.banner?.kind === "actor" ? parsedAuthor.banner : null;
  const controlAuthor = parseAuthorControlLabel(row.author_control_label);
  let banner = parsedAuthor.banner;
  if (actorBanner && controlAuthor) {
    if (nameKey(parsedAuthor.author) !== nameKey(controlAuthor)) banner = null;
  } else if (
    actorBanner &&
    domAuthor &&
    actorBanner.actor.localeCompare(domAuthor, undefined, {
      sensitivity: "accent",
    }) !== 0
  ) {
    banner = null;
  }
  const author =
    controlAuthor ||
    (banner ? parsedAuthor.author : "") ||
    domAuthor ||
    parsedAuthor.author;
  const links = normalizeHomeFeedLinks(row.links);
  const engagement = banner?.kind === "actor" ? banner : null;
  const authorSlug = resolveMemberSlug(links, author);
  const authorCompanySlug = authorSlug
    ? undefined
    : resolveCompanySlug(links, author);
  const engagerSlug = engagement
    ? resolveMemberSlug(links, engagement.actor)
    : undefined;
  const profileUrlFor = (slug: string) => `https://www.linkedin.com/in/${slug}`;
  const counts = parseHomeFeedEngagement(row);
  const metadata: Record<string, unknown> = {
    author,
    ...homeFeedEngagementMetadata(counts),
  };
  if (engagement) {
    metadata.social_actor = engagement.actor;
    metadata.social_action = engagement.action;
    if (engagerSlug) {
      metadata.social_actor_slug = engagerSlug;
      metadata.social_actor_profile_url = profileUrlFor(engagerSlug);
    }
  }
  if (authorSlug) {
    metadata.author_linkedin_slug = authorSlug;
    metadata.author_profile_url = profileUrlFor(authorSlug);
  }
  // A same-named person elsewhere in the card leaves the author unattributed;
  // the photo follows the same rule instead of taking whichever loaded.
  const authorAvatarUrl =
    authorSlug || authorCompanySlug
      ? resolveAvatarUrl(row.avatars, author)
      : undefined;
  if (authorAvatarUrl) metadata.author_avatar_url = authorAvatarUrl;

  const embeddedUrn = row.post_identity?.match(
    /(?:(shareId|ugcPostId)=|urn:li:(activity|share|ugcPost):)(\d{6,})|urn:li:(groupPost):(\d+-\d{6,})/i
  );
  const embeddedId = embeddedUrn?.[3] ?? embeddedUrn?.[5];
  const embeddedNamespace = linkedInUrnNamespace(
    embeddedUrn?.[1] ?? embeddedUrn?.[2] ?? embeddedUrn?.[4] ?? ""
  );
  const postUrl = normalizeLinkedInPostUrl(
    row.post_url ??
      (embeddedId ? `urn:li:${embeddedNamespace}:${embeddedId}` : "")
  );
  return {
    author,
    authorSlug,
    ...(authorCompanySlug ? { authorCompanySlug } : {}),
    postUrl: postUrl || undefined,
    metadata,
  };
}

/**
 * The stored text of a post or comment: its own body boxes, each without the
 * clamp button's "… more". A card with no body box (an image-only post) keeps
 * the whole card text, as before.
 */
function homeFeedPayloadText(row: HomeFeedRow): string {
  const boxes = Array.isArray(row.text_boxes) ? row.text_boxes : [];
  const texts = boxes
    .map((box) => stripMore(box?.text ?? ""))
    .filter(Boolean);
  return texts.length > 0 ? texts.join("\n\n") : (row.body ?? "");
}

function isHomeFeedRowNoise(
  row: HomeFeedRow,
  context: HomeFeedRowContext
): boolean {
  return isHomeFeedNoise(row.body ?? "", {
    authorControlLabel: row.author_control_label,
    hasDurableIdentity: Boolean(homeFeedPostIdentityKey(row, context)),
  });
}

/**
 * Map cs_scrape home-feed rows to event envelopes. A scraped permalink still
 * wins when a row carries one, but current cards expose none, so the canonical
 * post identity is normally the activity/share/ugcPost/groupPost id embedded in
 * `post_identity`. The scrape-only componentkey never becomes an event origin,
 * and a post without either durable identity is not emitted. Native comments
 * carry their own durable id and point at the stable parent-post origin.
 * Home-feed posts expose no reliable timestamp, so the caller stamps
 * occurred_at with the sync time.
 */
export function buildHomeFeedEvents(
  rows: HomeFeedRow[],
  occurredAt: Date
): EventEnvelope[] {
  const seenOrigins = new Set<string>();
  const events: EventEnvelope[] = [];
  // Each row carries its own context: LinkedIn recycles the componentkey, so
  // keying per-row state on row.id would let one card's author and permalink
  // stand in for a different post that reused the key.
  const prepared: Array<{
    row: HomeFeedRow;
    body: string;
    context: HomeFeedRowContext;
    nativeIdentity?: HomeFeedCommentIdentity;
    parentCommentIdentity?: HomeFeedCommentIdentity;
  }> = [];
  const postContextsByIdentity = new Map<string, HomeFeedRowContext>();
  const commentContextsById = new Map<string, HomeFeedRowContext>();
  for (const row of rows) {
    if (!row?.id || !row.body) continue;
    const nativeIdentity = parseHomeFeedCommentIdentity(row.id);
    const enclosingCommentIdentity = parseHomeFeedCommentIdentity(
      row.parent_comment_identity
    );
    const parentCommentIdentity =
      enclosingCommentIdentity?.commentId !== nativeIdentity?.commentId
        ? enclosingCommentIdentity
        : undefined;
    const context = buildHomeFeedRowContext(row);
    if (!nativeIdentity && isHomeFeedRowNoise(row, context)) {
      continue;
    }
    prepared.push({
      row,
      body: homeFeedPayloadText(row),
      context,
      ...(nativeIdentity ? { nativeIdentity } : {}),
      ...(parentCommentIdentity ? { parentCommentIdentity } : {}),
    });
    if (nativeIdentity) {
      commentContextsById.set(nativeIdentity.commentId, context);
    } else {
      const identityKey = homeFeedPostIdentityKey(row, context);
      if (identityKey && !postContextsByIdentity.has(identityKey)) {
        postContextsByIdentity.set(identityKey, context);
      }
    }
  }
  for (const {
    row,
    body,
    context,
    nativeIdentity,
    parentCommentIdentity,
  } of prepared) {
    if (nativeIdentity) {
      const originId = `li_comment_${nativeIdentity.commentId}`;
      if (seenOrigins.has(originId)) continue;
      seenOrigins.add(originId);
      const parentIdentityKey = `${nativeIdentity.parentNamespace}:${nativeIdentity.parentId}`;
      const parentOriginId = homeFeedPostOriginId(parentIdentityKey);
      const immediateParentOriginId = parentCommentIdentity
        ? `li_comment_${parentCommentIdentity.commentId}`
        : parentOriginId;
      const parent = postContextsByIdentity.get(parentIdentityKey);
      const parentComment = parentCommentIdentity
        ? commentContextsById.get(parentCommentIdentity.commentId)
        : undefined;
      const sourceUrl =
        parent?.postUrl ??
        normalizeLinkedInPostUrl(
          `urn:li:${nativeIdentity.parentNamespace}:${nativeIdentity.parentId}`
        );
      const counts = parseHomeFeedEngagement(row);
      const commentMetadata: Record<string, unknown> = {
        ...context.metadata,
        ...homeFeedEngagementMetadata(counts),
        parent_post_origin_id: parentOriginId,
        comment_urn: nativeIdentity.urn,
        comment_id: nativeIdentity.commentId,
        parent_activity_id: nativeIdentity.parentId,
        parent_activity_namespace: nativeIdentity.parentNamespace,
      };
      if (parentCommentIdentity) {
        commentMetadata.parent_comment_origin_id = immediateParentOriginId;
        commentMetadata.parent_comment_id = parentCommentIdentity.commentId;
        commentMetadata.is_reply = true;
        if (parentComment) {
          commentMetadata.parent_comment_author = parentComment.author;
          if (parentComment.authorSlug) {
            commentMetadata.parent_comment_author_linkedin_slug =
              parentComment.authorSlug;
            commentMetadata.parent_comment_author_profile_url = `https://www.linkedin.com/in/${parentComment.authorSlug}`;
          }
        }
      }
      if (parent) {
        commentMetadata.parent_author = parent.author;
        if (parent.authorSlug) {
          commentMetadata.parent_author_linkedin_slug = parent.authorSlug;
          commentMetadata.parent_author_profile_url = `https://www.linkedin.com/in/${parent.authorSlug}`;
        }
      }
      events.push({
        origin_id: originId,
        origin_parent_id: immediateParentOriginId,
        payload_text: body,
        attachments: normalizeHomeFeedMedia(row.comment_media),
        author_name: context.author,
        occurred_at: occurredAt,
        origin_type: "comment",
        ...(sourceUrl ? { source_url: sourceUrl } : {}),
        score: homeFeedEngagementScore(counts),
        metadata: commentMetadata,
      });
      continue;
    }

    const identityKey = homeFeedPostIdentityKey(row, context);
    if (!identityKey) continue;
    const originId = homeFeedPostOriginId(identityKey);
    if (seenOrigins.has(originId)) continue;
    seenOrigins.add(originId);
    const counts = parseHomeFeedEngagement(row);
    // The identity key already proved a durable post id, so a canonical URL is
    // always derivable. Deriving it from the key is the normal path now that
    // post_url comes back empty; it also covers a scraped permalink that did
    // not normalize (post_url holding the bare /feed/ surface).
    const sourceUrl =
      context.postUrl ?? normalizeLinkedInPostUrl(`urn:li:${identityKey}`);

    events.push({
      origin_id: originId,
      payload_text: body,
      attachments: normalizeHomeFeedMedia(row.post_media),
      author_name: context.author,
      // Feed posts expose no reliable timestamp; use the sync time.
      occurred_at: occurredAt,
      origin_type: "post",
      score: homeFeedEngagementScore(counts),
      // source_url is the durable post handle action callers (prepare_comment)
      // resolve directly.
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
      // A company author belongs to the post only: comment rows share the row
      // context, but their author is always the commenter.
      metadata: context.authorCompanySlug
        ? {
            ...context.metadata,
            author_company_slug: context.authorCompanySlug,
            author_company_url: companyPageUrl(context.authorCompanySlug),
          }
        : context.metadata,
    });
  }
  return events;
}

// ── prepare_comment handoff (browser stage, human submits) ───────────

type PrepareCommentResult = {
  prepared: boolean;
  tab_id: number;
  post_url: string;
  body: string;
  method: "evaluate";
  /** Whether the in-page handoff banner was injected. */
  banner_shown?: boolean;
  /** Truncated reason shown on the banner (if any). */
  reason_preview?: string;
  message: string;
};

/**
 * Canonical casing for the LinkedIn URN namespace an id came from. share and
 * ugcPost and groupPost ids live in different id spaces than activity ids, so
 * the namespace has to survive normalization; /feed/update/ resolves them all.
 */
function linkedInUrnNamespace(
  token: string
): "activity" | "share" | "ugcPost" | "groupPost" {
  const normalized = token.toLowerCase();
  if (normalized === "shareid" || normalized === "share") return "share";
  if (normalized === "ugcpostid" || normalized === "ugcpost") return "ugcPost";
  if (normalized === "grouppost") return "groupPost";
  return "activity";
}

/**
 * Normalize a post URL or activity id into a linkedin.com update URL.
 * Accepts full URLs, `urn:li:activity:…` / `urn:li:share:…` /
 * `urn:li:ugcPost:…` / `urn:li:groupPost:<group>-<post>`, bare activity digits,
 * or `/feed/update/…` paths.
 */
export function normalizeLinkedInPostUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;

  // Bare activity id (digits only, possibly with li_post_ prefix from events).
  const bareId = raw.replace(/^li_post_/, "");
  if (/^\d{6,}$/.test(bareId)) {
    return `https://www.linkedin.com/feed/update/urn:li:activity:${bareId}`;
  }

  // Post URNs or shorthand, with a compound id only for groupPost.
  const urnMatch = raw.match(
    /(?:urn:li:)?(?:(activity|share|ugcPost):(\d{6,})|(groupPost):(\d+-\d{6,}))/i
  );
  if (urnMatch && !raw.includes("://") && !raw.startsWith("/")) {
    const ns = linkedInUrnNamespace(urnMatch[1] ?? urnMatch[3] ?? "");
    return `https://www.linkedin.com/feed/update/urn:li:${ns}:${urnMatch[2] ?? urnMatch[4] ?? ""}`;
  }

  try {
    const withScheme = raw.startsWith("//")
      ? `https:${raw}`
      : raw.startsWith("/")
        ? `https://www.linkedin.com${raw}`
        : raw.includes("://")
          ? raw
          : `https://${raw}`;
    const u = new URL(withScheme);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.protocol = "https:";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) {
      return null;
    }
    // Prefer canonical feed/update URLs when we can extract a post id, keeping
    // whichever URN namespace the source URL used.
    const urnInUrl = `${u.pathname}${u.search}`.match(
      /(?:urn(?::|%3A)li(?::|%3A))?(?:(activity|share|ugcPost)(?::|%3A|-)(\d{6,})|(groupPost)(?::|%3A|-)(\d+-\d{6,}))/i
    );
    if (urnInUrl) {
      const ns = linkedInUrnNamespace(urnInUrl[1] ?? urnInUrl[3] ?? "");
      return `https://www.linkedin.com/feed/update/urn:li:${ns}:${urnInUrl[2] ?? urnInUrl[4] ?? ""}`;
    }
    return null;
  } catch {
    return null;
  }
}

function isLinkedInShortPostUrl(input: string | undefined): boolean {
  if (!input) return false;
  try {
    const url = new URL(input);
    return (
      url.protocol === "https:" &&
      url.hostname === "lnkd.in" &&
      url.pathname.startsWith("/p/")
    );
  } catch {
    return false;
  }
}

// Short-link resolution is best-effort: an unresolved link fails the sync
// loudly instead, so a failure is never retried.
const shortLinkHttp = createHttpClient({
  errorPrefix: "LinkedIn short link",
  retry: false,
});

/** Resolve LinkedIn's Copy-link short URL to its durable post URN URL. */
export async function resolveLinkedInShortPostUrl(
  input: string
): Promise<string | null> {
  let shortUrl: URL;
  try {
    shortUrl = new URL(input);
  } catch {
    return null;
  }
  if (!isLinkedInShortPostUrl(shortUrl.href)) return null;

  try {
    // `raw`: the redirect this reads is a 3xx, which `request` would throw on.
    const response = await shortLinkHttp.raw(shortUrl.href, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    const location = response.headers.get("location");
    if (!location) return normalizeLinkedInPostUrl(response.url);
    return normalizeLinkedInPostUrl(new URL(location, shortUrl).href);
  } catch {
    return null;
  }
}

export async function resolveHomeFeedPostUrls(
  rows: HomeFeedRow[]
): Promise<HomeFeedRow[]> {
  return Promise.all(
    rows.map(async (row) => {
      const postUrl = row.post_url?.trim();
      if (!postUrl || normalizeLinkedInPostUrl(postUrl)) return row;
      const resolved = await resolveLinkedInShortPostUrl(postUrl);
      return resolved ? { ...row, post_url: resolved } : row;
    })
  );
}

function unresolvedHomeFeedPostRows(rows: HomeFeedRow[]): HomeFeedRow[] {
  return rows.filter((row) => {
    if (!row?.id || !row.body) return false;
    const context = buildHomeFeedRowContext(row);
    if (
      parseHomeFeedCommentIdentity(row.id) ||
      isHomeFeedRowNoise(row, context)
    ) {
      return false;
    }
    return !homeFeedPostIdentityKey(row, context);
  });
}

function unresolvedHomeFeedShortUrlCount(rows: HomeFeedRow[]): number {
  return rows.filter((row) => {
    if (!row?.id || !row.body || parseHomeFeedCommentIdentity(row.id)) {
      return false;
    }
    const context = buildHomeFeedRowContext(row);
    return (
      !isHomeFeedRowNoise(row, context) && isLinkedInShortPostUrl(row.post_url)
    );
  }).length;
}

/** True when navigate landed on login / authwall rather than the post. */
export function isLinkedInAuthWall(url: string | null | undefined): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return (
    lower.includes("/login") ||
    lower.includes("/authwall") ||
    lower.includes("/checkpoint") ||
    lower.includes("uas/login")
  );
}

function chromeOriginsInput(): { allowed_origins: string[] } {
  return { allowed_origins: LINKEDIN_ALLOWED_ORIGINS };
}

/** Cap the explanation shown in the in-page banner. */
export const truncateHandoffReason = truncateSharedHandoffReason;

const LINKEDIN_HANDOFF_INSTRUCTION =
  "Review the draft and click Post yourself \u2014 Lobu did not submit.";
const LINKEDIN_HANDOFF_FOOTER =
  "After posting or editing, record the outcome in Lobu Activity. You can also reject it with a reason.";
const LINKEDIN_HANDOFF_COMPOSER_SELECTORS = [
  ".comments-comment-box-comment__text-editor .ql-editor",
  ".comments-comment-box__form .ql-editor",
  'div.ql-editor[contenteditable="true"]',
  'div[role="textbox"][contenteditable="true"]',
];
const LINKEDIN_HANDOFF_HOST_SELECTORS = [".comments-comment-box", "form"];

/**
 * JS expression: inject a small Lobu handoff banner on the page.
 * The banner points the user to the side panel for the run details.
 * Best-effort; LinkedIn re-renders may remove it.
 */
export function buildInjectHandoffBannerExpression(opts: {
  reason?: string;
  title?: string;
}): string {
  return buildSharedHandoffBannerExpression({
    reason: opts.reason,
    title: opts.title ?? "Lobu staged this comment",
    instruction: LINKEDIN_HANDOFF_INSTRUCTION,
    footer: LINKEDIN_HANDOFF_FOOTER,
    composerSelectors: LINKEDIN_HANDOFF_COMPOSER_SELECTORS,
    hostSelectors: LINKEDIN_HANDOFF_HOST_SELECTORS,
  });
}

/** JS expression: open the comment composer if collapsed, then fill it. */
export function buildFillCommentExpression(body: string): string {
  // JSON.stringify for safe embedding of the draft text.
  const textLit = JSON.stringify(body);
  return `(async()=>{
  const text = ${textLit};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function visible(el) {
    if (!el) return false;
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function findComposer() {
    const selectors = [
      '.comments-comment-box-comment__text-editor .ql-editor',
      '.comments-comment-box__form .ql-editor',
      'form.comments-comment-box__form div.ql-editor',
      'div.comments-comment-texteditor .ql-editor',
      'div.ql-editor[contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'div[contenteditable="true"][aria-label*="comment" i]',
      'div[contenteditable="true"][data-placeholder*="comment" i]',
    ];
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (el && visible(el)) return el;
      } catch (_) {}
    }
    // Broader: any visible contenteditable textbox in a comments region.
    const regions = document.querySelectorAll(
      '.comments-comment-box, .feed-shared-update-v2__comments-container, [class*="comments-comment"]'
    );
    for (const region of regions) {
      const el = region.querySelector('[contenteditable="true"]');
      if (el && visible(el)) return el;
    }
    return null;
  }

  // SAFETY: never click submit controls. Only the human posts.
  function isSubmitLabel(label) {
    const n = String(label || '').replace(/\\s+/g, ' ').trim();
    if (/^(post|submit|send|publish|share)$/i.test(n)) return true;
    if (/^(post|submit|send)\\s+(comment|reply)$/i.test(n)) return true;
    return false;
  }
  function isOpenLabel(label) {
    if (isSubmitLabel(label)) return false;
    const n = String(label || '').replace(/\\s+/g, ' ').trim();
    return (
      /^comment$/i.test(n) ||
      /^comments$/i.test(n) ||
      /^comment on /i.test(n) ||
      /^leave a comment/i.test(n) ||
      /^post a comment/i.test(n)
    );
  }

  function openComposer() {
    if (findComposer()) return true;
    const nodes = Array.from(
      document.querySelectorAll('button, [role="button"]')
    );
    for (const el of nodes) {
      if (!visible(el)) continue;
      const label = (
        el.getAttribute('aria-label') ||
        el.innerText ||
        el.textContent ||
        ''
      )
        .replace(/\\s+/g, ' ')
        .trim();
      if (isSubmitLabel(label)) continue;
      if (isOpenLabel(label)) {
        el.click();
        return true;
      }
    }
    return false;
  }

  openComposer();
  await sleep(600);
  let composer = findComposer();
  if (!composer) {
    openComposer();
    await sleep(800);
    composer = findComposer();
  }
  if (!composer) {
    return { ok: false, reason: 'composer_not_found' };
  }

  const existing = (composer.innerText || composer.textContent || '').trim();
  if (existing && existing !== text.trim()) {
    return { ok: false, reason: 'existing_draft', submitted: false };
  }
  if (existing === text.trim()) {
    return { ok: true, reason: 'already_prepared', preview: existing.slice(0, 120), submitted: false };
  }
  composer.focus();
  try {
    document.execCommand('selectAll', false, undefined);
    document.execCommand('delete', false, undefined);
  } catch (_) {
    composer.textContent = '';
  }
  // insertText only — never Enter / Cmd+Enter (those can submit on LinkedIn).
  const inserted = document.execCommand('insertText', false, text);
  if (!inserted) {
    composer.textContent = text;
    composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  }
  await sleep(100);
  const got = (composer.innerText || composer.textContent || '').trim();
  // Scroll composer into view so the human sees the draft. Do NOT click Post.
  try { composer.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) {}
  return {
    ok: got.length > 0,
    reason: got.length > 0 ? 'typed' : 'empty_after_type',
    preview: got.slice(0, 120),
    used_insert_text: !!inserted,
    submitted: false,
  };
})()`;
}

/**
 * Stage a LinkedIn comment in the exact user-opened page: activate → fill
 * composer. The ordinary Lobu notification is created by the calling Automation.
 *
 * HARD RULE — never auto-post:
 *  - never click Post / Submit / Send
 *  - never press Enter / Cmd+Enter after typing
 *  - only open the composer (Comment) + type draft text
 * The human must click Post themselves.
 */
export async function prepareLinkedInComment(
  dispatcher: ChromeActionDispatcher,
  opts: {
    postUrl: string;
    body: string;
    /** Short explanation for the in-page banner. */
    reason?: string;
    /** Inject in-page handoff banner (default true). */
    banner?: boolean;
  }
): Promise<PrepareCommentResult> {
  const body = opts.body.trim();
  if (!body) {
    throw new Error("prepare_comment: body must be non-empty");
  }
  const postUrl = normalizeLinkedInPostUrl(opts.postUrl);
  if (!postUrl) {
    throw new Error(
      `prepare_comment: invalid post_url / activity_id: ${JSON.stringify(opts.postUrl)}`
    );
  }
  const banner = opts.banner !== false;
  const reasonPreview = truncateHandoffReason(opts.reason);

  const nav = await dispatcher.dispatch<{
    tab_id?: number;
    current_url?: string;
    title?: string;
  }>("navigate", {
    // LinkedIn rewrites /feed/update/<urn> to its trailing-slash form after
    // load, and an activated tab is only drivable on its exact URL, so the
    // caller's activation target is this same trailing-slash page URL.
    url: `${postUrl}/`,
    require_page_activation: true,
    ...chromeOriginsInput(),
  });
  const tabId = nav.tab_id;
  if (typeof tabId !== "number") {
    throw new Error("prepare_comment: navigate did not return tab_id");
  }
  if (isLinkedInAuthWall(nav.current_url)) {
    throw Object.assign(
      new Error(
        `Not logged into LinkedIn (landed on ${nav.current_url}). Sign in in the paired Chrome profile, then retry.`
      ),
      { code: "AUTH_MISSING" as const }
    );
  }

  // Give the post chrome a beat to hydrate the social-action bar.
  try {
    await dispatcher.dispatch("wait_for_selector", {
      tab_id: tabId,
      selector:
        'button, [role="button"], .feed-shared-social-action-bar, .comments-comment-box',
      timeout_ms: 8000,
      ...chromeOriginsInput(),
    });
  } catch {
    // Non-fatal — the DOM fill below still checks the composer.
  }

  // Fill only through the DOM, which can read the composer before writing. An
  // accessibility textbox does not expose an existing draft, so there is no
  // type_ref fallback.
  let evalOut:
    | {
        value?: {
          ok?: boolean;
          reason?: string;
          preview?: string;
          submitted?: boolean;
        };
        exception?: string;
      }
    | undefined;
  try {
    evalOut = await dispatcher.dispatch<NonNullable<typeof evalOut>>(
      "evaluate",
      {
        tab_id: tabId,
        expression: buildFillCommentExpression(body),
        await_promise: true,
        ...chromeOriginsInput(),
      }
    );
  } catch {
    // Failure is reported below; never fill an editor whose contents cannot be checked.
  }
  const value = evalOut?.value;
  if (value?.reason === "existing_draft") {
    throw new Error(
      "prepare_comment: preserving your existing draft; clear it before preparing another comment"
    );
  }
  if (value?.submitted === true) {
    throw new Error(
      "prepare_comment: fill expression reported submitted=true — aborting (must never auto-post)"
    );
  }
  if (evalOut?.exception || !value?.ok) {
    throw new Error(
      "prepare_comment: could not fill comment composer (the DOM draft could not be verified). Is the post still available and commentable?"
    );
  }

  let bannerShown = false;
  if (banner) {
    try {
      const bannerOut = await dispatcher.dispatch<{
        value?: { ok?: boolean; anchored?: boolean };
        exception?: string;
      }>("evaluate", {
        tab_id: tabId,
        expression: buildInjectHandoffBannerExpression({
          reason: reasonPreview,
        }),
        await_promise: true,
        ...chromeOriginsInput(),
      });
      bannerShown = bannerOut.value?.ok === true && !bannerOut.exception;
    } catch {
      // Banner is best-effort; draft is already staged.
    }
  }

  return {
    prepared: true,
    tab_id: tabId,
    post_url: postUrl,
    body,
    method: "evaluate",
    banner_shown: bannerShown,
    reason_preview: reasonPreview,
    message:
      "Comment staged in your browser. Review the draft and click Post yourself — Lobu did not submit.",
  };
}

// ── verify_staged_comment (read: did the human Post?) ────────────────

export type ScrapedComment = {
  author?: string;
  text: string;
};

export type VerifyStagedCommentResult = {
  /** True when a visible comment matches the expected body. */
  verified: boolean;
  post_url: string;
  body: string;
  tab_id?: number;
  comments_scanned: number;
  match?: {
    author?: string;
    text_preview: string;
    match_kind: "exact" | "prefix" | "contains";
  };
  /** Why verification failed or was inconclusive. */
  reason?: string;
  message: string;
};

/** Collapse whitespace / case for comment body comparison. */
export function normalizeCommentMatchText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Match staged draft text against a scraped comment body.
 * Allows LinkedIn "…more" truncation and longer surrounding blocks.
 */
export function commentBodiesMatch(
  expected: string,
  actual: string
): { ok: true; kind: "exact" | "prefix" | "contains" } | { ok: false } {
  const e = normalizeCommentMatchText(expected);
  const a = normalizeCommentMatchText(actual);
  if (!e || !a) return { ok: false };
  if (a === e) return { ok: true, kind: "exact" };
  // Partial matches must be distinctive enough not to verify common phrases.
  if (Math.min(e.length, a.length) < 24) return { ok: false };
  // LinkedIn may truncate the visible comment before its "See more" control.
  if (e.startsWith(a)) return { ok: true, kind: "prefix" };
  // Some DOM variants wrap the comment body in a longer text block.
  if (a.includes(e)) return { ok: true, kind: "contains" };
  return { ok: false };
}

/**
 * JS expression: scrape visible comments on a LinkedIn post/permalink page.
 * Best-effort DOM selectors — LinkedIn class names churn.
 */
export function buildScrapeCommentsExpression(): string {
  return `(() => {
  const roots = [
    ...document.querySelectorAll('article.comments-comment-item'),
    ...document.querySelectorAll('.comments-comment-item'),
    ...document.querySelectorAll('.comments-comment-entity'),
    ...document.querySelectorAll('[class*="comments-comment-item"]'),
  ];
  const seen = new Set();
  const out = [];
  for (const root of roots) {
    if (!(root instanceof HTMLElement)) continue;
    if (seen.has(root)) continue;
    seen.add(root);
    const textEl =
      root.querySelector('.update-components-text') ||
      root.querySelector('.comments-comment-item__main-content') ||
      root.querySelector('[class*="comment-item__main"]') ||
      root.querySelector('.feed-shared-inline-show-more-text') ||
      root.querySelector('[data-test-id="main-feed-activity-card"] span[dir="ltr"]') ||
      root.querySelector('span[dir="ltr"]');
    let text = (textEl?.innerText || textEl?.textContent || '').replace(/\\s+/g, ' ').trim();
    // Drop "See more" / "…more" chrome.
    text = text.replace(/\\s*…?\\s*see more\\s*$/i, '').replace(/\\s*…more\\s*$/i, '').trim();
    if (!text || text.length < 2) continue;
    const authorEl =
      root.querySelector('.comments-post-meta__name-text') ||
      root.querySelector('.comments-comment-meta__description-title') ||
      root.querySelector('a[href*="/in/"] span[aria-hidden="true"]') ||
      root.querySelector('a[href*="/in/"]');
    const author = (authorEl?.textContent || '').replace(/\\s+/g, ' ').trim() || undefined;
    out.push({ author, text: text.slice(0, 2000) });
    if (out.length >= 80) break;
  }
  return { ok: true, comments: out, count: out.length, url: location.href };
})()`;
}

/**
 * Re-open a LinkedIn post and check whether a comment matching `body` is visible.
 * Read-only — never types or submits. Matching is best-effort DOM scrape.
 */
export async function verifyLinkedInStagedComment(
  dispatcher: ChromeActionDispatcher,
  opts: {
    postUrl: string;
    body: string;
    /** Require the author's display name to include this (case-insensitive). */
    author_hint?: string;
    focus?: boolean;
  }
): Promise<VerifyStagedCommentResult> {
  const body = opts.body.trim();
  if (!body) {
    throw new Error("verify_staged_comment: body must be non-empty");
  }
  const postUrl = normalizeLinkedInPostUrl(opts.postUrl);
  if (!postUrl) {
    throw new Error(
      `verify_staged_comment: invalid post_url / activity_id: ${JSON.stringify(opts.postUrl)}`
    );
  }
  const authorHint = opts.author_hint?.trim().toLowerCase() || undefined;
  const focus = opts.focus !== false;

  const nav = await dispatcher.dispatch<{
    tab_id?: number;
    current_url?: string;
  }>("navigate", {
    url: postUrl,
    new_tab: true,
    wait_for_load: true,
    ...chromeOriginsInput(),
  });
  const tabId = nav.tab_id;
  if (typeof tabId !== "number") {
    throw new Error("verify_staged_comment: navigate did not return tab_id");
  }
  if (isLinkedInAuthWall(nav.current_url)) {
    throw Object.assign(
      new Error(
        `Not logged into LinkedIn (landed on ${nav.current_url}). Sign in in the paired Chrome profile, then retry.`
      ),
      { code: "AUTH_MISSING" as const }
    );
  }

  try {
    await dispatcher.dispatch("wait_for_selector", {
      tab_id: tabId,
      selector:
        ".comments-comment-item, .comments-comment-entity, .feed-shared-update-v2, article",
      timeout_ms: 8000,
      ...chromeOriginsInput(),
    });
  } catch {
    // Non-fatal — page may still expose comments.
  }

  // Best-effort: expand the comments section / load more (never Post).
  try {
    await dispatcher.dispatch("evaluate", {
      tab_id: tabId,
      expression: `(() => {
        const labels = [/^(load|show|view) more comments/i, /^\\d+\\s+comments?$/i, /^comments$/i];
        const clickables = [
          ...document.querySelectorAll('button, [role="button"], a'),
        ];
        const control = clickables.find((el) => {
          const n = (el.textContent || '').replace(/\\s+/g, ' ').trim();
          return n && labels.some((re) => re.test(n));
        });
        if (control) {
          try { control.click(); } catch (_) {}
        }
        return !!control;
      })()`,
      await_promise: false,
      ...chromeOriginsInput(),
    });
  } catch {
    // Expand is optional.
  }

  try {
    await dispatcher.dispatch("wait_for_selector", {
      tab_id: tabId,
      selector: ".comments-comment-item, .comments-comment-entity",
      timeout_ms: 3000,
      ...chromeOriginsInput(),
    });
  } catch {
    // A post can legitimately have no comments.
  }

  if (focus) {
    try {
      await dispatcher.dispatch("focus_tab", {
        tab_id: tabId,
        draw_attention: true,
        ...chromeOriginsInput(),
      });
    } catch {
      // Focus is best-effort.
    }
  }

  let comments: ScrapedComment[] = [];
  try {
    const scrape = await dispatcher.dispatch<{
      value?: { comments?: unknown; count?: number };
      exception?: string;
    }>("evaluate", {
      tab_id: tabId,
      expression: buildScrapeCommentsExpression(),
      await_promise: true,
      ...chromeOriginsInput(),
    });
    if (scrape.exception) {
      return {
        verified: false,
        post_url: postUrl,
        body,
        tab_id: tabId,
        comments_scanned: 0,
        reason: `scrape_exception: ${scrape.exception}`,
        message:
          "Could not scrape comments on the page. Open the post in Chrome and confirm the comment is visible.",
      };
    }
    const raw = scrape.value?.comments;
    if (Array.isArray(raw)) {
      comments = raw.filter(
        (c): c is ScrapedComment =>
          !!c &&
          typeof c === "object" &&
          typeof c.text === "string" &&
          c.text.trim().length > 0 &&
          (c.author === undefined || typeof c.author === "string")
      );
    }
  } catch (err) {
    return {
      verified: false,
      post_url: postUrl,
      body,
      tab_id: tabId,
      comments_scanned: 0,
      reason: err instanceof Error ? err.message : String(err),
      message: "Comment scrape failed (extension evaluate error).",
    };
  }

  const candidates = authorHint
    ? comments.filter((c) =>
        (c.author ?? "").toLowerCase().includes(authorHint)
      )
    : comments;

  for (const c of candidates) {
    const m = commentBodiesMatch(body, c.text);
    if (!m.ok) continue;
    return {
      verified: true,
      post_url: postUrl,
      body,
      tab_id: tabId,
      comments_scanned: comments.length,
      match: {
        author: c.author,
        text_preview: c.text.slice(0, 160),
        match_kind: m.kind,
      },
      message: `Verified: a visible comment matches the staged draft${
        c.author ? ` (author: ${c.author})` : ""
      }.`,
    };
  }

  return {
    verified: false,
    post_url: postUrl,
    body,
    tab_id: tabId,
    comments_scanned: comments.length,
    reason:
      comments.length === 0
        ? "no_comments_visible"
        : authorHint
          ? "no_matching_comment_for_author"
          : "no_matching_comment",
    message:
      comments.length === 0
        ? "No comments visible on the post yet. The human may not have posted, comments may be collapsed, or the DOM selectors missed them."
        : "Comments are visible but none matched the staged draft body. The human may have edited the text before posting.",
  };
}

export function filterPostsSinceCheckpoint(
  posts: LinkedInPost[],
  checkpoint: LinkedInCheckpoint
): LinkedInPost[] {
  const seenIds = new Set<string>();
  const checkpointPostId = normalizeCheckpointPostId(checkpoint.last_post_id);
  const checkpointTimestamp = checkpoint.last_timestamp
    ? new Date(checkpoint.last_timestamp).getTime()
    : null;

  const filtered: LinkedInPost[] = [];
  for (const post of posts) {
    if (!post.id || !post.text || seenIds.has(post.id)) continue;
    seenIds.add(post.id);

    if (checkpointPostId && post.id === checkpointPostId) break;
    if (
      checkpointTimestamp !== null &&
      post.publishedAt.getTime() <= checkpointTimestamp
    ) {
      continue;
    }

    filtered.push(post);
  }

  return filtered;
}

// ── Voyager API Response Parsers ──────────────────────────────

export function parseCompanyUpdates(
  _url: string,
  json: unknown
): LinkedInPost[] {
  const posts: LinkedInPost[] = [];
  const data = json as any;

  // Build URN lookup from `included` array (LinkedIn GraphQL uses references)
  const included: any[] = data?.included ?? [];
  const byUrn: Record<string, any> = {};
  for (const item of included) {
    const urn = item.entityUrn || item.$id;
    if (urn) byUrn[urn] = item;
  }

  // Find feed elements - LinkedIn nests under data.data with a long key
  const feedRoot = data?.data?.data ?? data?.data ?? data;
  let elements: any[] = [];
  for (const key of Object.keys(feedRoot)) {
    const val = feedRoot[key];
    if (val?.["*elements"] && Array.isArray(val["*elements"])) {
      elements = val["*elements"];
      break;
    }
    if (val?.elements && Array.isArray(val.elements)) {
      elements = val.elements;
      break;
    }
  }

  const resolve = (ref: any) =>
    (typeof ref === "string" ? byUrn[ref] : ref) ?? {};

  for (const ref of elements) {
    const el = resolve(ref);

    // Get commentary text (may be a reference)
    const commentaryObj = resolve(el["*commentary"] ?? el.commentary);
    const textObj = commentaryObj?.text ?? commentaryObj;
    const text = textObj?.text ?? textObj?.attributedText?.text ?? "";
    if (!text) continue;

    // Get actor
    const actorObj = resolve(el["*actor"] ?? el.actor);
    const authorName = actorObj?.name?.text ?? actorObj?.name ?? "Unknown";
    const authorDesc =
      actorObj?.description?.text ?? actorObj?.description ?? undefined;

    // Actor identity: the member's immutable `urn:li:fsd_profile:<id>` and the
    // vanity `/in/<slug>`. Voyager threads the profile urn through several
    // shapes — the actor may be a ref into `included`, and the urn hides under
    // `*miniProfile` (a bare urn string OR a ref to resolve), `miniProfile` (a
    // bare urn string OR an object with `entityUrn`), `urn`, or `entityUrn`.
    // normalizeLinkedInMemberId returns null for a non-person urn (e.g. a
    // company actor's `urn:li:fsd_company:…`), so a company-authored post yields
    // no member id and its attribution match-only-gates off (createWhen).
    const authorUrn: string =
      (typeof actorObj?.["*miniProfile"] === "string"
        ? actorObj["*miniProfile"]
        : resolve(actorObj?.["*miniProfile"])?.entityUrn) ??
      (typeof actorObj?.miniProfile === "string"
        ? actorObj.miniProfile
        : actorObj?.miniProfile?.entityUrn) ??
      actorObj?.urn ??
      actorObj?.entityUrn ??
      "";
    const authorMemberId = normalizeLinkedInMemberId(authorUrn) ?? undefined;
    const authorProfileUrl: string =
      actorObj?.navigationContext?.actionTarget ??
      actorObj?.navigationUrl ??
      resolve(actorObj?.["*miniProfile"])?.publicIdentifier ??
      "";
    // normalizeLinkedInSlug pulls the `/in/<slug>` segment from a full URL (and
    // returns null for a company `/company/…` URL or anything slug-invalid).
    const authorSlug = normalizeLinkedInSlug(authorProfileUrl);
    // A company actor navigates to its `/company/<slug>` page. Require the
    // `/company/` path: a bare publicIdentifier is a member's vanity slug.
    const authorCompanySlug =
      !authorMemberId && !authorSlug && isCompanyHref(authorProfileUrl)
        ? normalizeLinkedInCompanySlug(authorProfileUrl)
        : null;

    // Get social counts
    const socialRef = el["*socialDetail"] ?? el.socialDetail;
    const social = resolve(socialRef);
    const counts =
      social?.totalSocialActivityCounts ??
      social?.socialActivityCountsInsight?.totalSocialActivityCounts ??
      {};

    // Get URN for ID
    const urn = el.entityUrn ?? el["*backendUrn"] ?? "";
    const urnParts = urn.split(":");
    const id =
      urnParts[urnParts.length - 1] ||
      `li_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    // Get timestamp
    const metadata = resolve(el["*metadata"] ?? el.metadata);
    const publishedAt = metadata?.publishedAt ?? el.createdAt ?? Date.now();

    posts.push({
      id,
      text,
      author: authorName,
      authorHeadline: typeof authorDesc === "string" ? authorDesc : undefined,
      authorMemberId: authorMemberId || undefined,
      authorSlug: authorSlug ?? undefined,
      authorCompanySlug: authorCompanySlug ?? undefined,
      likes: counts.numLikes ?? 0,
      comments: counts.numComments ?? 0,
      shares: counts.numShares ?? 0,
      publishedAt: new Date(publishedAt),
    });
  }

  return posts;
}

function parseJobListings(_url: string, json: unknown): LinkedInJob[] {
  const jobs: LinkedInJob[] = [];
  const data = json as any;

  const elements = data?.elements ?? data?.data?.elements ?? [];

  for (const element of elements) {
    const jobPosting = element?.jobPosting ?? element;
    const title = jobPosting?.title ?? element?.title ?? "";
    if (!title) continue;

    const urnParts = (
      jobPosting?.entityUrn ??
      element?.dashEntityUrn ??
      ""
    ).split(":");
    const id =
      urnParts[urnParts.length - 1] ||
      `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    jobs.push({
      id,
      title,
      location: jobPosting?.formattedLocation ?? jobPosting?.location ?? "",
      postedAt: new Date(
        jobPosting?.listedAt ?? element?.createdAt ?? Date.now()
      ),
      url: `https://www.linkedin.com/jobs/view/${id}`,
      description: jobPosting?.description?.text ?? undefined,
    });
  }

  return jobs;
}

// ── Config Schemas ────────────────────────────────────────────

const companyUpdatesConfigSchema = {
  type: "object",
  required: ["company_url"],
  properties: {
    company_url: {
      type: "string",
      description:
        'LinkedIn company page URL (e.g., "https://www.linkedin.com/company/openai")',
    },
    max_scrolls: {
      type: "integer",
      minimum: 1,
      maximum: 20,
      default: 5,
      description: "Maximum scroll iterations for pagination (default: 5)",
    },
  },
};

const liveMessagesConfigSchema = {
  type: "object",
  properties: {
    inbox: {
      type: "string",
      pattern: "^(?:me|urn:li:fsd_pageMailbox:[0-9]+)$",
      default: "me",
      description:
        'Whose inbox to read: "me" (default) for the signed-in member, or a company page\'s mailbox URN (urn:li:fsd_pageMailbox:<number>, the mailboxUrn the page\'s admin inbox at /company/<id>/admin/inbox/ requests; it differs from the company id). The signed-in member must administer the page. Changing it restarts the feed\'s subscription from a fresh baseline.',
    },
  },
};

const homeFeedConfigSchema = {
  type: "object",
  properties: {
    max_scrolls: {
      type: "integer",
      minimum: 1,
      maximum: 30,
      default: 8,
      description:
        "Maximum scroll iterations for the home feed (default: 8). Upper end of the range when min_scrolls is set.",
    },
    min_scrolls: {
      type: "integer",
      minimum: 1,
      maximum: 30,
      description:
        "Optional lower bound. When set below max_scrolls, each sync picks a uniform random scroll count in [min_scrolls, max_scrolls].",
    },
    create_engager_people: {
      type: "boolean",
      default: true,
      description:
        "Create a new person for each member who reacted to, commented on, or was replied to on a feed post (default: true). When off, those members are still linked to people that already exist, but no new people are created for them. Post authors are always created.",
    },
  },
};

/** Per-run scroll budget: fixed max_scrolls, or uniform [min_scrolls, max_scrolls]. */
function readHomeScrollBudget(config: {
  max_scrolls?: number;
  min_scrolls?: number;
}): number {
  const max = Math.max(1, Math.min(30, Number(config.max_scrolls ?? 8) || 8));
  if (config.min_scrolls === undefined || config.min_scrolls === null) {
    return max;
  }
  const min = Math.max(1, Math.min(max, Number(config.min_scrolls) || 1));
  if (min >= max) return max;
  return min + Math.floor(Math.random() * (max - min + 1));
}

const jobsConfigSchema = {
  type: "object",
  required: ["company_url"],
  properties: {
    company_url: {
      type: "string",
      description:
        'LinkedIn company page URL (e.g., "https://www.linkedin.com/company/openai")',
    },
    max_scrolls: {
      type: "integer",
      minimum: 1,
      maximum: 10,
      default: 3,
      description: "Maximum scroll iterations for job listings (default: 3)",
    },
  },
};

// ── Connector ─────────────────────────────────────────────────

/**
 * True when a raw post reference is a LinkedIn HOME-FEED surface with no
 * specific post identity (e.g. `https://www.linkedin.com/feed/`, the feed
 * root, `/feed/hashtag/…`, or a bare `/feed/update` with no id). Such a URL
 * addresses the whole feed, not a post — prepare_comment must never treat it
 * as a durable post id (it would enqueue a doomed navigate and fail). Only
 * consulted after normalizeLinkedInPostUrl returned null, so any input that
 * resolves to a durable post URL is already handled.
 */
export function isGenericLinkedInFeedUrl(raw: string): boolean {
  try {
    const withScheme = raw.startsWith("//")
      ? `https:${raw}`
      : raw.startsWith("/")
        ? `https://www.linkedin.com${raw}`
        : raw.includes("://")
          ? raw
          : `https://${raw}`;
    const u = new URL(withScheme);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) {
      return false;
    }
    const path = u.pathname.replace(/\/+$/, "");
    // A URL that carries a durable post identity (urn:li:…) is not the bare
    // feed surface, even though it lives under /feed/ — it resolves to a real
    // post. Only paths with NO embedded identity are "generic feed".
    if (/urn(?::|%3A)li(?::|%3A)(?:activity|share|ugcPost)/i.test(path)) {
      return false;
    }
    // Any other /feed/ path is a feed surface once no durable post id
    // resolved — the feed root, /feed/hashtag/<tag>, /feed/trending, and a
    // bare /feed/update (no urn). Nothing that normalizes to a real post URL
    // reaches here, so a prefix match is safe and complete.
    return path === "/feed" || path.startsWith("/feed/");
  } catch {
    return false;
  }
}

/**
 * Non-failing result for a post reference that is not a supported durable
 * identifier. `success: true` so the action completes WITHOUT a failed
 * operational run — a not_actionable input is not a Lobu infrastructure
 * incident. `output.status` lets callers distinguish this from a real stage.
 */
function notActionableMissingPostId(postUrlRaw: string): ActionResult {
  return {
    success: true,
    output: {
      status: "not_actionable",
      reason: "missing_durable_post_id",
      post_url: postUrlRaw,
      message:
        "A durable LinkedIn post identifier is required (e.g. urn:li:activity:…, a /feed/update/urn:li:… URL, or the canonical post URL from a synced post event). The provided reference addresses the LinkedIn home feed, not a specific post.",
    },
  };
}

/** One sync pass's output; `syncFeed` commits it as a single page. */
interface LinkedInSyncPage {
  events: EventEnvelope[];
  checkpoint: LinkedInCheckpoint;
  metadata?: Record<string, unknown>;
}

export default class LinkedInConnector extends ConnectorRuntime<
  LinkedInCheckpoint,
  LinkedInConfig
> {
  readonly definition: RuntimeConnectorDefinition<
    LinkedInCheckpoint,
    LinkedInConfig
  > = {
    key: "linkedin",
    name: "LinkedIn",
    description:
      "Read LinkedIn feeds, notifications, and recent inbox messages through paired Chrome. Subscribe to source changes, store 1:1 message history on the people you talk to, answer direct messages, manage your network (connection requests, follows), and prepare message, post, or comment drafts for human submission.",
    version: "3.29.1",
    faviconDomain: "linkedin.com",
    // Live feeds bind a signed-in Chrome account.
    browser: {
      authMethods: ["browser"],
      origins: ["https://www.linkedin.com"],
      accountProbe: {
        url: LINKEDIN_HOME_URL,
        // Only the self-profile endpoint; vanity profile URLs can be renamed.
        expression: `(async () => {
          const raw = document.cookie.split('; ').find(cookie => cookie.startsWith('JSESSIONID='));
          if (!raw) return null;
          const csrf = decodeURIComponent(raw.slice(11)).replace(/^"|"$/g, '');
          const response = await fetch('/voyager/api/me', {
            credentials: 'include',
            headers: { 'csrf-token': csrf, 'x-restli-protocol-version': '2.0.0' },
          });
          if (response.status === 401 || response.status === 403) return null;
          if (!response.ok) throw new Error('LinkedIn account check failed (HTTP ' + response.status + ')');
          const self = await response.json();
          const accountId = self.miniProfile?.entityUrn;
          return typeof accountId === 'string' && accountId ? { accountId } : null;
        })()`,
      },
    },
    authSchema: {
      methods: [
        {
          type: "browser",
          mode: "live",
        },
        // Keep browser first: connection setup uses the first authenticated
        // method, while sign-in independently discovers OAuth loginScopes.
        {
          type: "oauth",
          provider: "linkedin",
          requiredScopes: [],
          loginScopes: ["openid", "profile", "email"],
          loginProvisioning: { autoCreateConnection: false },
          authorizationUrl: "https://www.linkedin.com/oauth/v2/authorization",
          tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
          userinfoUrl: "https://api.linkedin.com/v2/userinfo",
          tokenEndpointAuthMethod: "client_secret_post",
          clientIdKey: "LINKEDIN_CLIENT_ID",
          clientSecretKey: "LINKEDIN_CLIENT_SECRET",
          description:
            "Identity-only LinkedIn sign-in. Feeds use the paired browser.",
          setupInstructions:
            "Enable Sign In with LinkedIn using OpenID Connect in your LinkedIn app. Register /api/auth/oauth2/callback/linkedin on your Lobu origin for sign-in, then enter the client ID and client secret.",
        },
      ],
    },
    // Source subscriptions deliver only declared keys. Declaring any replaces the
    // eventKinds-derived catalog, so every feed kind is listed here.
    automationEvents: [
      {
        key: "notification.changed",
        label: "Notification Changed",
        resourceType: "notification",
        description:
          "A new or changed notification reference. Read its content from the notifications feed.",
      },
      {
        key: "message.created",
        label: "Message Created",
        resourceType: "message",
        description:
          "A new inbox message reference. Read its content from the live messages feed by id:<message URN>. A reply Automation can answer a direct message in its conversation.",
        capabilities: { replyToSource: true },
      },
      {
        key: "source.gap",
        label: "Source Gap",
        description:
          "Catch-up reached the end of what LinkedIn exposes, so earlier changes at this conversation or notification position may be missing.",
      },
      { key: "message", label: "Direct Message" },
      { key: "post", label: "Post" },
      { key: "comment", label: "Comment" },
      { key: "job_posting", label: "Job Posting" },
    ],
    feeds: {
      // ── Live (Chrome-extension) feeds ──────────────────────────
      notifications: {
        key: "notifications",
        name: "Notifications",
        description:
          "Read notification content and links without marking them seen. Subscriptions check once per minute while the paired browser is online; grouped notification content changes activate Automations, and catch-up beyond the scan budget reports a source gap. Exact source timestamps are unavailable.",
        read: (ctx) => readLinkedInInbox(ctx),
        observe: (ctx) => observeLinkedInInbox(ctx),
        webhook: {
          mode: "trigger",
          events: ["notification.changed", "source.gap"],
        },
        eventKinds: {
          "notification.changed": {
            description: "A new or meaningfully changed LinkedIn notification",
          },
          "source.gap": {
            description:
              "Catch-up scanned its page budget without reaching a known notification",
          },
        },
      },
      live_messages: {
        key: "live_messages",
        name: "Live Messages",
        description:
          "Read recent messages from inbox conversations without marking them seen. The cursor pages conversations and their recent message pages, not a full history export; `id:<message URN>` reads one recent message back. Rows carry the conversation's thread_id and full conversation_id, whether it is a group, the sender's member id, slug and name, and the message's content_kind; a company page inbox's rows also carry the visitor's topic when LinkedIn shows one. The `inbox` setting reads a company page's inbox the signed-in member administers instead of the member's own. Subscriptions check once per minute while the browser is online and report catch-up gaps.",
        configSchema: liveMessagesConfigSchema,
        read: (ctx) => readLinkedInInbox(ctx),
        observe: (ctx) => observeLinkedInInbox(ctx),
        webhook: { mode: "trigger", events: ["message.created", "source.gap"] },
        eventKinds: {
          "message.created": { description: "A new LinkedIn inbox message" },
          "source.gap": {
            description:
              "A conversation's recent message page may hide older catch-up messages",
          },
        },
      },
      direct_messages: {
        sync: (ctx) => syncLinkedInDirectMessages(ctx),
        key: "direct_messages",
        name: "Direct Messages",
        description:
          "Store your 1:1 inbox messages, both sides, on the person you are talking to; group conversations are skipped. Runs only on the feed's schedule or a manual run, never by itself. Each run reads one page of conversations without marking anything seen, from the most recent activity down to what the previous pass stored (at most five pages), and keeps each changed conversation's recent message page, not its full history.",
        eventKinds: {
          message: {
            description: "A message in a 1:1 LinkedIn conversation",
            attributions: LINKEDIN_DIRECT_MESSAGE_ATTRIBUTIONS,
            metadataSchema: {
              type: "object",
              properties: {
                conversation_id: { type: "string" },
                content_kind: {
                  type: "string",
                  description: "text, media (attachments) or revoked (recalled).",
                },
                has_attachments: { type: "boolean" },
                from_me: {
                  type: "boolean",
                  description: "Whether the signed-in member sent the message.",
                },
                sender_member_id: { type: "string" },
                sender_slug: { type: "string" },
                sender_name: { type: "string" },
                counterpart_member_id: {
                  type: "string",
                  description: "Member id of the person on the other side.",
                },
                counterpart_slug: { type: "string" },
                counterpart_name: { type: "string" },
              },
            },
          },
        },
      },
      home_feed: {
        sync: (ctx) => this.syncFeed(ctx),
        key: "home_feed",
        name: "Home Feed",
        description: "Your personalized LinkedIn home feed.",
        configSchema: homeFeedConfigSchema,
        eventKinds: {
          post: {
            description: "A post from your personalized LinkedIn home feed",
            attributions: LINKEDIN_HOME_FEED_ATTRIBUTIONS,
            metadataSchema: {
              type: "object",
              properties: {
                author: { type: "string" },
                author_linkedin_slug: { type: "string" },
                author_profile_url: { type: "string" },
                author_avatar_url: {
                  type: "string",
                  description: "Author profile photo or company logo URL",
                },
                author_company_slug: {
                  type: "string",
                  description:
                    "The `/company/<slug>` of the company page that wrote the post, when the author is a company.",
                },
                author_company_url: { type: "string" },
                create_engager_people: {
                  type: "boolean",
                  description:
                    "The connection's create_engager_people setting when the post was read.",
                },
                social_actor: {
                  type: "string",
                  description:
                    "Member whose engagement surfaced this post (likes/commented/reposted banners).",
                },
                social_action: {
                  type: "string",
                  description:
                    "Engagement verb: like, love, celebrate, support, insightful, funny, comment, repost.",
                },
                social_actor_slug: { type: "string" },
                social_actor_profile_url: { type: "string" },
                reactions: { type: "number" },
                comments: { type: "number" },
                reposts: { type: "number" },
              },
            },
          },
          comment: {
            description:
              "A complete comment or reply on a personalized feed post",
            attributions: LINKEDIN_HOME_COMMENT_ATTRIBUTIONS,
            metadataSchema: {
              type: "object",
              properties: {
                author: { type: "string" },
                author_linkedin_slug: { type: "string" },
                author_profile_url: { type: "string" },
                author_avatar_url: {
                  type: "string",
                  description: "Commenter profile photo URL",
                },
                parent_post_origin_id: { type: "string" },
                parent_author: { type: "string" },
                parent_author_linkedin_slug: { type: "string" },
                parent_author_profile_url: { type: "string" },
                comment_urn: { type: "string" },
                comment_id: { type: "string" },
                parent_activity_id: { type: "string" },
                parent_activity_namespace: { type: "string" },
                parent_comment_origin_id: { type: "string" },
                parent_comment_id: { type: "string" },
                parent_comment_author: { type: "string" },
                parent_comment_author_linkedin_slug: { type: "string" },
                parent_comment_author_profile_url: { type: "string" },
                is_reply: { type: "boolean" },
                create_engager_people: {
                  type: "boolean",
                  description:
                    "The connection's create_engager_people setting when the comment was read.",
                },
                reactions: { type: "number" },
                comments: { type: "number" },
                reposts: { type: "number" },
              },
            },
          },
        },
      },
      company_updates: {
        sync: (ctx) => this.syncFeed(ctx),
        key: "company_updates",
        name: "Company Updates",
        description: "Posts and updates from the company LinkedIn page.",
        configSchema: companyUpdatesConfigSchema,
        eventKinds: {
          post: {
            description: "A company LinkedIn post",
            attributions: LINKEDIN_POST_AUTHOR_ATTRIBUTIONS,
            metadataSchema: {
              type: "object",
              properties: {
                author_headline: { type: "string" },
                author_member_id: { type: "string" },
                author_linkedin_slug: { type: "string" },
                author_company_slug: {
                  type: "string",
                  description:
                    "The `/company/<slug>` of the company page that wrote the post, when the author is a company.",
                },
                author_company_url: { type: "string" },
                likes: { type: "number" },
                comments: { type: "number" },
                shares: { type: "number" },
              },
            },
          },
        },
      },
      jobs: {
        sync: (ctx) => this.syncFeed(ctx),
        key: "jobs",
        name: "Job Listings",
        description: "Open job positions (hiring velocity signal).",
        configSchema: jobsConfigSchema,
        eventKinds: {
          job_posting: {
            description: "An open job listing",
            metadataSchema: {
              type: "object",
              properties: {
                location: { type: "string" },
              },
            },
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
          "Set the Like reaction on one exact LinkedIn post and verify it after reload. Already-matching posts are unchanged. Preserves other reaction types. Never comments or posts; selection and budgets belong to the Automation.",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          required: ["post_url", "liked"],
          properties: {
            post_url: { type: "string", format: "uri" },
            liked: { type: "boolean" },
          },
          additionalProperties: false,
        },
      },
      send_connection_request: {
        key: "send_connection_request",
        name: "Send connection request",
        kind: "write",
        description:
          `Send a LinkedIn connection request to one member, with an optional note, and verify it is pending after reload. A member already connected or with a pending request is unchanged. Refuses when LinkedIn offers no Connect option (code not_connectable), asks for the member's email and none was given (email_required), reports its own invitation limit (invitation_limit_reached), or shows a page this connector does not recognize (page_unrecognized, found before anything was clicked), and stops at ${DAILY_CONNECTION_REQUEST_LIMIT} requests per account per UTC day from one browser (daily_limit_reached). Choosing whom to invite belongs to the calling Automation or agent.`,
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          required: ["profile_url"],
          additionalProperties: false,
          properties: {
            profile_url: {
              type: "string",
              format: "uri",
              title: "Profile",
              description:
                "The member's LinkedIn profile URL, e.g. https://www.linkedin.com/in/<slug>/.",
            },
            note: {
              type: "string",
              title: "Note",
              maxLength: 300,
              "x-multiline": true,
              description: "Optional personal note sent with the invitation.",
            },
            email: {
              type: "string",
              title: "Email",
              maxLength: 254,
              description:
                "The member's email address, only when LinkedIn requires it to connect.",
            },
          },
        },
        outputSchema: {
          type: "object",
          properties: {
            url: { type: "string" },
            name: { type: "string" },
            relation: {
              type: "string",
              enum: ["connected", "pending", "none", "unavailable"],
            },
            degree: { type: ["string", "null"] },
            following: { type: ["boolean", "null"] },
            changed: { type: "boolean" },
            verified: { type: "boolean" },
            requests_sent_today: { type: "number" },
          },
        },
      },
      withdraw_connection_request: {
        key: "withdraw_connection_request",
        name: "Withdraw connection request",
        kind: "write",
        description:
          "Withdraw the pending LinkedIn connection request sent to one member and verify it is gone after reload. A member without a pending request is unchanged. LinkedIn may block re-inviting the same member for a few weeks after a withdrawal.",
        annotations: {
          openWorldHint: true,
          destructiveHint: true,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          required: ["profile_url"],
          additionalProperties: false,
          properties: {
            profile_url: {
              type: "string",
              format: "uri",
              title: "Profile",
              description:
                "The member's LinkedIn profile URL, e.g. https://www.linkedin.com/in/<slug>/.",
            },
          },
        },
        outputSchema: {
          type: "object",
          properties: {
            url: { type: "string" },
            name: { type: "string" },
            relation: {
              type: "string",
              enum: ["connected", "pending", "none", "unavailable"],
            },
            degree: { type: ["string", "null"] },
            following: { type: ["boolean", "null"] },
            changed: { type: "boolean" },
            verified: { type: "boolean" },
          },
        },
      },
      remove_connection: {
        key: "remove_connection",
        name: "Remove connection",
        kind: "write",
        description:
          "Remove one member from your LinkedIn connections and verify after reload. A member who is not a connection is unchanged. The member is not notified; reconnecting needs a new request they must accept.",
        annotations: {
          openWorldHint: true,
          destructiveHint: true,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          required: ["profile_url"],
          additionalProperties: false,
          properties: {
            profile_url: {
              type: "string",
              format: "uri",
              title: "Profile",
              description:
                "The member's LinkedIn profile URL, e.g. https://www.linkedin.com/in/<slug>/.",
            },
          },
        },
        outputSchema: {
          type: "object",
          properties: {
            url: { type: "string" },
            name: { type: "string" },
            relation: {
              type: "string",
              enum: ["connected", "pending", "none", "unavailable"],
            },
            degree: { type: ["string", "null"] },
            following: { type: ["boolean", "null"] },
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
          "Follow or unfollow one LinkedIn member or company page as the connected account and verify it after reload. An already-matching target is unchanged. Following never sends a connection request. Selection and budgets belong to the calling Automation or agent.",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          required: ["target_url", "following"],
          additionalProperties: false,
          properties: {
            target_url: {
              type: "string",
              format: "uri",
              title: "Member or company",
              description:
                "A LinkedIn member profile (https://www.linkedin.com/in/<slug>/) or company page (https://www.linkedin.com/company/<slug>/) URL.",
            },
            following: { type: "boolean" },
          },
        },
        outputSchema: {
          type: "object",
          properties: {
            url: { type: "string" },
            name: { type: "string" },
            relation: {
              type: "string",
              enum: ["connected", "pending", "none", "unavailable"],
            },
            degree: { type: ["string", "null"] },
            following: { type: ["boolean", "null"] },
            changed: { type: "boolean" },
            verified: { type: "boolean" },
          },
        },
      },
      list_sent_invitations: {
        key: "list_sent_invitations",
        name: "List sent invitations",
        kind: "read",
        description:
          "List the connection requests you have sent that are still pending, newest first: member name, headline, profile URL and when it was sent, read from LinkedIn's sent invitations with the signed-in session in the paired Chrome browser. Read-only.",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          },
        },
        outputSchema: {
          type: "object",
          properties: {
            invitations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  headline: { type: ["string", "null"] },
                  profile_url: { type: ["string", "null"] },
                  sent: {
                    type: ["string", "null"],
                    format: "date-time",
                    description: "When the invitation was sent.",
                  },
                },
              },
            },
            total: { type: ["number", "null"] },
            truncated: { type: "boolean" },
          },
        },
      },
      send_message: {
        key: "send_message",
        name: "Send direct message",
        kind: "write",
        description:
          "Send a text direct message on LinkedIn and confirm it appears in the conversation. Pass exactly one target. conversation_id replies into an exact existing conversation: a member-inbox row's thread_id, or a row's full conversation_id to reply from the inbox the message came from (a company page the signed-in member administers). profile_url messages a 1st-degree connection from the member's own inbox: it reuses the conversation with that person, or opens one when there is none, and returns its conversation_id. Members who are not 1st-degree connections and group conversations are refused; posts and comments stay draft-only through prepare_post and prepare_comment. Sends at most once per operation run: repeating operations.execute with the same idempotency_key returns that run's result instead of sending again. A run that fails because delivery is uncertain is not retried; check the conversation before starting a new send.",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: {
            conversation_id: {
              type: "string",
              pattern:
                "^(?:[A-Za-z0-9_-]+=*|urn:li:msg_conversation:\\((?:urn:li:fsd_profile:[A-Za-z0-9_-]+|urn:li:fsd_pageMailbox:[0-9]+),[A-Za-z0-9_-]+=*\\))$",
              maxLength: 500,
              title: "Conversation",
              description:
                "The row's thread_id (the member's own inbox) or its full conversation_id (the inbox it names).",
              "x-lookup": { operation: "lookup_conversations" },
            },
            profile_url: {
              type: "string",
              format: "uri",
              maxLength: 500,
              title: "Profile",
              description:
                "Instead of a conversation: the LinkedIn profile URL of a 1st-degree connection, e.g. https://www.linkedin.com/in/<name>/.",
            },
            text: {
              type: "string",
              title: "Message",
              minLength: 1,
              maxLength: 3000,
              "x-multiline": true,
            },
          },
        },
      },
      lookup_conversations: {
        key: "lookup_conversations",
        name: "Look up conversations",
        description:
          "Show LinkedIn direct-message conversations as the person on the other side: name, headline and profile photo, read from the conversation list in the paired Chrome browser. Pass values (thread_id or full conversation_id, as send_message takes) to resolve those conversations, query to match a person's name among recent member-inbox conversations, or neither for the recent ones. Group conversations and values not found among recent conversations are left out. Read-only.",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            values: {
              type: "array",
              maxItems: 20,
              items: { type: "string", maxLength: 500 },
            },
            query: { type: "string", maxLength: 200 },
          },
        },
        outputSchema: {
          type: "object",
          required: ["items"],
          properties: {
            items: {
              type: "array",
              maxItems: 20,
              items: {
                type: "object",
                required: ["value", "label"],
                properties: {
                  value: { type: "string" },
                  label: { type: "string" },
                  description: { type: "string" },
                  image_url: { type: "string", format: "uri" },
                },
              },
            },
          },
        },
      },
      prepare_message: {
        key: "prepare_message",
        name: "Prepare message",
        kind: "write",
        description:
          "Prepare a text reply in an exact existing conversation. Execute with activation: { kind: 'page_visit', urls: [conversation_url] }. When the user visits that URL, fill its empty composer. The user clicks Send. Never sends or overwrites a draft.",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: false,
        },
        inputSchema: {
          type: "object",
          required: ["conversation_url", "body"],
          additionalProperties: false,
          properties: {
            conversation_url: { type: "string", format: "uri" },
            body: { type: "string", minLength: 1, maxLength: 3000, "x-multiline": true },
          },
        },
      },
      prepare_post: {
        key: "prepare_post",
        name: "Prepare personal post",
        kind: "write",
        description: `Prepare a text post for the signed-in member. Execute with activation: { kind: 'page_visit', urls: ['${LINKEDIN_HOME_URL}'] }. When the user visits that page, open its personal post composer and fill an empty draft. The user clicks Post. Never publishes or overwrites a draft.`,
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: false,
        },
        inputSchema: {
          type: "object",
          required: ["body"],
          additionalProperties: false,
          properties: {
            body: { type: "string", minLength: 1, maxLength: 3000, "x-multiline": true },
          },
        },
      },
      prepare_comment: {
        key: "prepare_comment",
        name: "Prepare comment",
        description:
          "Stage a comment draft after the user opens the exact LinkedIn post (fill composer, banner). The page-activation target is the post page URL with a trailing slash (https://www.linkedin.com/feed/update/urn:li:activity:<id>/), the form LinkedIn settles on. NEVER opens a tab or submits — the human must click Post.",
        // Page activation is separate from org policy approval. This action only
        // fills the composer; the human performs the irreversible Post click.
        // The fill expression skips submit-labelled controls and never presses Enter.
        kind: "write",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: false,
        },
        inputSchema: {
          type: "object",
          required: ["body"],
          anyOf: [{ required: ["post_url"] }, { required: ["activity_id"] }],
          properties: {
            post_url: {
              type: "string",
              description:
                'LinkedIn post URL, or activity id / URN (e.g. "https://www.linkedin.com/feed/update/urn:li:activity:7312345678901234567", "urn:li:activity:7312345678901234567", or "7312345678901234567").',
            },
            activity_id: {
              type: "string",
              description:
                "Activity id when post_url is omitted (digits or urn:li:activity:…).",
            },
            body: {
              type: "string",
              description:
                "Draft comment text. Left in the composer for the user to edit/send.",
              minLength: 1,
              maxLength: 3000,
              "x-multiline": true,
            },
            reason: {
              type: "string",
              description:
                "Optional short explanation for the in-page banner (truncated).",
              maxLength: 500,
            },
            banner: {
              type: "boolean",
              description:
                "Inject a small in-page Lobu handoff banner (default true).",
            },
          },
        },
        outputSchema: {
          type: "object",
          properties: {
            prepared: { type: "boolean" },
            status: {
              type: "string",
              enum: ["not_actionable", "prepared"],
              description:
                "prepared after the draft is staged; not_actionable when the input did not carry a durable post id (no browser action was taken).",
            },
            reason: {
              type: "string",
              description:
                "Present with status=not_actionable: why the input was not actionable (e.g. missing_durable_post_id).",
            },
            tab_id: { type: "integer" },
            post_url: { type: "string" },
            body: { type: "string" },
            method: { type: "string" },
            banner_shown: { type: "boolean" },
            reason_preview: { type: "string" },
            message: { type: "string" },
          },
        },
      },
      verify_staged_comment: {
        key: "verify_staged_comment",
        name: "Verify staged comment",
        description:
          "Re-open a LinkedIn post in the paired Chrome browser and check whether a comment matching the draft body is visible. Read-only — never posts. Best-effort DOM scrape (not a guarantee of publication).",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          required: ["body"],
          anyOf: [{ required: ["post_url"] }, { required: ["activity_id"] }],
          properties: {
            post_url: {
              type: "string",
              description:
                "LinkedIn post URL, activity id, or URN (same shapes as prepare_comment).",
            },
            activity_id: {
              type: "string",
              description:
                "Activity id when post_url is omitted (digits or urn:li:activity:…).",
            },
            body: {
              type: "string",
              description: "Expected comment text (the staged draft).",
              minLength: 1,
              maxLength: 3000,
              "x-multiline": true,
            },
            author_hint: {
              type: "string",
              description:
                "Optional author display-name substring to require when matching.",
              maxLength: 200,
            },
            focus: {
              type: "boolean",
              description:
                "Bring the post tab to the foreground (default true).",
            },
          },
        },
        outputSchema: {
          type: "object",
          properties: {
            verified: { type: "boolean" },
            status: {
              type: "string",
              enum: ["not_actionable", "verified"],
              description:
                "verified after a matching comment is found; not_actionable when the input did not carry a durable post id (no browser action was taken).",
            },
            reason: {
              type: "string",
              description:
                "Present whenever verification did not succeed: why (e.g. missing_durable_post_id, no_matching_comment, no_comments_visible, scrape_exception).",
            },
            post_url: { type: "string" },
            body: { type: "string" },
            tab_id: { type: "integer" },
            comments_scanned: { type: "integer" },
            match: {
              type: "object",
              properties: {
                author: { type: "string" },
                text_preview: { type: "string" },
                match_kind: {
                  type: "string",
                  enum: ["exact", "prefix", "contains"],
                },
              },
            },
            message: { type: "string" },
          },
        },
      },
      read_my_activity: {
        key: "read_my_activity",
        name: "Read my activity",
        description:
          "Read the signed-in member's own recent LinkedIn posts and comments from their profile activity pages in the paired Chrome browser, and return them without storing any events. Read-only.",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            kinds: {
              type: "array",
              items: { type: "string", enum: ["posts", "comments"] },
              description:
                'Which activity lists to read. Default ["posts", "comments"].',
            },
            max_scrolls: {
              type: "integer",
              minimum: 1,
              maximum: 10,
              description: "Scroll passes per list (default 3).",
            },
          },
        },
      },
      read_home_feed: {
        key: "read_home_feed",
        name: "Read home feed",
        description:
          "Read the signed-in member's current LinkedIn home feed in the paired Chrome browser, and return the visible posts and comments without storing any events. Read-only.",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            max_scrolls: {
              type: "integer",
              minimum: 1,
              maximum: 10,
              description: "Scroll passes over the feed (default 6).",
            },
          },
        },
      },
      search_people: {
        key: "search_people",
        name: "Search people",
        description:
          "Search LinkedIn members in the paired Chrome browser and return one page of results without storing any events. Each person has name, headline, location, profile URL, connection degree, verified badge, current or past position when LinkedIn shows one (otherwise the matching snippet), and mutual connections (count, the named people with profile URLs, and a search URL for all of them). `location` is resolved to LinkedIn's location filter through its location lookup; when no location matches, it is added to the keywords instead and `location_filter.applied` reports \"keywords\". Read-only.",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["keywords"],
          properties: {
            keywords: {
              type: "string",
              minLength: 1,
              maxLength: 200,
              description: "Free-text search terms.",
            },
            title: {
              type: "string",
              maxLength: 200,
              description: "Filter by job title text.",
            },
            company: {
              type: "string",
              maxLength: 200,
              description: "Filter by company name text.",
            },
            location: {
              type: "string",
              maxLength: 200,
              description:
                'Place name, e.g. "London". Applied as LinkedIn\'s location filter when it resolves, otherwise folded into keywords.',
            },
            network: {
              type: "array",
              items: { type: "string", enum: ["1st", "2nd", "3rd"] },
              description: "Restrict to these connection degrees.",
            },
            page: {
              type: "integer",
              minimum: 1,
              maximum: 10,
              description: "1-based results page (default 1).",
            },
          },
        },
      },
      read_profile: {
        key: "read_profile",
        name: "Read profile",
        description:
          "Read one LinkedIn member profile in the paired Chrome browser: name, pronouns, headline, location, about, connection degree, followers, connection count, website, mutual connections, current and past positions (up to 15 each, with company, employment type, dates, duration, location, workplace type, description and company URL), education (up to 10, with degree, field of study, dates, grade, activities and description) and skills (up to 50, with endorsement counts). Contact info (email, phone, websites, birthday, address, connected since) is read only for 1st-degree connections and your own profile, when LinkedIn shows it. Returns without storing any events. Read-only.",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["profile_url"],
          properties: {
            profile_url: {
              type: "string",
              maxLength: 200,
              description: "Member profile URL, linkedin.com/in/<slug>.",
            },
          },
        },
      },
      search_companies: {
        key: "search_companies",
        name: "Search companies",
        description:
          "Search LinkedIn company pages in the paired Chrome browser and return one page of results without storing any events. Each company has name, industry, location, summary, followers, verified badge, whether you follow it, your connections who work there or follow it (count and search URL), and company URL. Read-only.",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["keywords"],
          properties: {
            keywords: {
              type: "string",
              minLength: 1,
              maxLength: 200,
              description: "Free-text search terms.",
            },
            page: {
              type: "integer",
              minimum: 1,
              maximum: 10,
              description: "1-based results page (default 1).",
            },
          },
        },
      },
      read_company: {
        key: "read_company",
        name: "Read company",
        description:
          "Read a LinkedIn company page's About tab in the paired Chrome browser: company ID, name, tagline, about, website, industry, company size, members on LinkedIn, headquarters, founded, type, specialties, phone, followers, verified page date, highlights, whether you follow it, and your connections who work there. Returns without storing any events. Read-only.",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["company_url"],
          properties: {
            company_url: {
              type: "string",
              maxLength: 200,
              description: "Company page URL, linkedin.com/company/<slug>.",
            },
          },
        },
      },
      search_posts: {
        key: "search_posts",
        name: "Search posts",
        description:
          "Search LinkedIn posts in the paired Chrome browser and return one page of up to 10 posts without storing any events. Each post has its URL, posted timestamp (and the relative time LinkedIn shows), edited flag, author (name, headline, profile or company URL, connection degree, verified and premium badges), body, hashtags, mentioned people and companies, outbound links, media (images, and videos with a thumbnail), and reaction, comment and repost counts. Results load only while Chrome draws the page, so the search window comes to the front for the read: about 15 seconds for page 1, longer for later pages. Read-only.",
        kind: "read",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["keywords"],
          properties: {
            keywords: {
              type: "string",
              minLength: 1,
              maxLength: 200,
              description: "Free-text search terms.",
            },
            sort: {
              type: "string",
              enum: ["relevant", "recent"],
              description: 'Result order (default "relevant").',
            },
            page: {
              type: "integer",
              minimum: 1,
              maximum: 10,
              description: "1-based results page (default 1).",
            },
          },
        },
      },
    },
  };

  async execute(ctx: ActionContext): Promise<ActionResult> {
    try {
      if (ctx.actionKey === "set_like") {
        if (typeof ctx.input.liked !== "boolean") {
          return { success: false, error: "liked must be a boolean" };
        }
        const url =
          typeof ctx.input.post_url === "string"
            ? normalizeLinkedInPostUrl(ctx.input.post_url)
            : null;
        if (!url)
          return {
            success: false,
            error: "post_url must identify an exact LinkedIn post",
          };
        return {
          success: true,
          output: await setLinkedInLike(
            requireBrowser(ctx),
            `${url}/`,
            ctx.input.liked
          ),
        };
      }
      if (ctx.actionKey === "send_message") {
        return await sendLinkedInMessage(ctx);
      }
      if (ctx.actionKey === "send_connection_request") {
        return await sendLinkedInConnectionRequest(ctx);
      }
      if (ctx.actionKey === "withdraw_connection_request") {
        return await withdrawLinkedInConnectionRequest(ctx);
      }
      if (ctx.actionKey === "remove_connection") {
        return await removeLinkedInConnection(ctx);
      }
      if (ctx.actionKey === "set_follow") {
        return await setLinkedInFollow(ctx);
      }
      if (ctx.actionKey === "list_sent_invitations") {
        return await listLinkedInSentInvitations(ctx);
      }
      if (ctx.actionKey === "lookup_conversations") {
        return await lookupLinkedInConversations(ctx);
      }
      if (
        ctx.actionKey === "prepare_message" ||
        ctx.actionKey === "prepare_post"
      ) {
        return await prepareLinkedInDraft(ctx);
      }
      if (ctx.actionKey === "read_my_activity") {
        return await readMyLinkedInActivity(ctx);
      }
      if (ctx.actionKey === "read_home_feed") {
        return await readHomeFeed(ctx);
      }
      if (ctx.actionKey === "search_people") {
        return await searchLinkedInPeople(ctx);
      }
      if (ctx.actionKey === "read_profile") {
        return await readLinkedInProfile(ctx);
      }
      if (ctx.actionKey === "search_companies") {
        return await searchLinkedInCompanies(ctx);
      }
      if (ctx.actionKey === "read_company") {
        return await readLinkedInCompany(ctx);
      }
      if (ctx.actionKey === "search_posts") {
        return await searchLinkedInPosts(ctx);
      }
      if (
        ctx.actionKey !== "prepare_comment" &&
        ctx.actionKey !== "verify_staged_comment"
      ) {
        return { success: false, error: `Unknown action: ${ctx.actionKey}` };
      }
      const body =
        typeof ctx.input.body === "string" ? ctx.input.body.trim() : "";
      if (!body) {
        return { success: false, error: "body is required" };
      }
      const postUrlRaw =
        (typeof ctx.input.post_url === "string" && ctx.input.post_url.trim()) ||
        (typeof ctx.input.activity_id === "string" &&
          ctx.input.activity_id.trim()) ||
        "";
      if (!postUrlRaw) {
        return {
          success: false,
          error: "post_url or activity_id is required",
        };
      }

      // Require a supported DURABLE post identifier BEFORE any browser
      // dispatch. A generic home-feed URL must not enqueue a doomed navigate:
      // return a non-failing not_actionable result instead (no failed run, no
      // computer-use action, not an infrastructure incident).
      const normalizedPostUrl = normalizeLinkedInPostUrl(postUrlRaw);
      if (!normalizedPostUrl) {
        if (isGenericLinkedInFeedUrl(postUrlRaw)) {
          return notActionableMissingPostId(postUrlRaw);
        }
        return {
          success: false,
          error: `post_url or activity_id must reference a specific LinkedIn post (got ${JSON.stringify(postUrlRaw)})`,
        };
      }

      const dispatcher = requireBrowser(ctx);

      if (ctx.actionKey === "verify_staged_comment") {
        const authorHint =
          typeof ctx.input.author_hint === "string"
            ? ctx.input.author_hint.trim()
            : "";
        const output = await verifyLinkedInStagedComment(dispatcher, {
          postUrl: normalizedPostUrl,
          body,
          author_hint: authorHint || undefined,
          focus: ctx.input.focus !== false,
        });
        return {
          success: true,
          output: {
            ...output,
            ...(output.verified ? { status: "verified" } : {}),
          },
        };
      }

      const reason =
        typeof ctx.input.reason === "string" ? ctx.input.reason.trim() : "";
      const output = await prepareLinkedInComment(dispatcher, {
        postUrl: normalizedPostUrl,
        body,
        reason: reason || undefined,
        banner: ctx.input.banner !== false,
      });
      return { success: true, output: { ...output, status: "prepared" } };
    } catch (error) {
      // Keep a sign-in code: operation recovery reads it, never the text.
      const code = (error as { code?: unknown } | null)?.code;
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        ...(code === "AUTH_MISSING" || code === "AUTH_INVALID" ? { error_code: code } : {}),
      };
    }
  }

  private async syncFeed(
    ctx: SyncContext<LinkedInCheckpoint, LinkedInConfig>
  ): Promise<SyncResult> {
    const page = await this.collectFeed(ctx);
    await ctx.commit(page.events, page.checkpoint);
    return { status: "complete", metadata: page.metadata };
  }

  private async collectFeed(
    ctx: SyncContext<LinkedInCheckpoint, LinkedInConfig>
  ): Promise<LinkedInSyncPage> {
    const feedKey = ctx.feedKey;
    if (
      feedKey === "home_feed" ||
      feedKey === "company_updates" ||
      feedKey === "jobs"
    ) {
      return this.syncLive(ctx);
    }
    throw new Error(`Unknown LinkedIn feed: ${feedKey}`);
  }

  // ── Live scrape dispatch ─────────────────────────────────────

  private async syncLive(
    ctx: SyncContext<LinkedInCheckpoint, LinkedInConfig>
  ): Promise<LinkedInSyncPage> {
    const config = ctx.config;
    const checkpoint = (ctx.checkpoint ?? {}) as LinkedInCheckpoint;
    const feedKey = ctx.feedKey;

    // home_feed is the one feed that needs a content-script scrape (the CDP
    // debugger stops the personalized feed from rendering) and takes no
    // company_url — it always reads LINKEDIN_HOME_URL.
    if (feedKey === "home_feed") {
      const homeScrolls = readHomeScrollBudget(config);
      return this.syncHomeFeed(
        homeScrolls,
        config.create_engager_people !== false,
        checkpoint,
        requireBrowser(ctx)
      );
    }

    if (!config.company_url) {
      throw new Error("company_url is required");
    }

    // Canonicalize the public alias before applying the exact browser grant.
    const companyUrl = new URL(config.company_url);
    if (companyUrl.hostname === "linkedin.com") {
      companyUrl.hostname = "www.linkedin.com";
    }
    const baseUrl = companyUrl.href.replace(/\/$/, "");
    const maxScrolls = config.max_scrolls ?? (feedKey === "jobs" ? 3 : 5);

    const dispatcher = requireBrowser(ctx);
    if (feedKey === "jobs") {
      return this.syncJobs(baseUrl, maxScrolls, checkpoint, dispatcher);
    }
    return this.syncUpdates(baseUrl, maxScrolls, checkpoint, dispatcher);
  }

  /**
   * Personalized home feed via the extension's content-script scrape. Network
   * capture can't read it (the CDP debugger stops the feed rendering), so we
   * dispatch a `cs_scrape` against LINKEDIN_HOME_URL with the home-feed
   * selectors. Use the same fresh scrape window as timeline reads: a hidden
   * persistent tab can leave LinkedIn's lazy-loaded feed on its initial batch.
   */
  private async syncHomeFeed(
    maxScrolls: number,
    createEngagerPeople: boolean,
    checkpoint: LinkedInCheckpoint,
    dispatcher: ChromeActionDispatcher
  ): Promise<LinkedInSyncPage> {
    const { items: rows, loggedIn } = await extensionDomScrape<HomeFeedRow>({
      dispatcher,
      url: LINKEDIN_HOME_URL,
      config: {
        ...HOME_FEED_SCRAPE_CONFIG,
        scroll: { ...HOME_FEED_SCRAPE_CONFIG.scroll, max: maxScrolls },
      },
      parseRows: (raw) =>
        (raw as HomeFeedRow[]).map((row) => ({
          ...row,
          post_identity: decodeHomeFeedPostIdentity(row.post_identity),
        })),
      allowedOrigins: LINKEDIN_ALLOWED_ORIGINS,
      persistent: false,
    });

    if (!loggedIn) {
      throw Object.assign(
        new Error(
          "Not logged into LinkedIn. Sign in to linkedin.com in the paired Chrome profile, then re-run the sync."
        ),
        { code: "AUTH_MISSING" as const }
      );
    }
    if (rows.length === 0) {
      throw new Error(
        "LinkedIn is logged in, but the home feed produced no post rows. Confirm that the paired browser is signed into LinkedIn and retry."
      );
    }

    const resolvedRows = await resolveHomeFeedPostUrls(rows);
    const unresolvedShortUrlCount =
      unresolvedHomeFeedShortUrlCount(resolvedRows);
    if (unresolvedShortUrlCount > 0) {
      throw new Error(
        `LinkedIn could not resolve ${unresolvedShortUrlCount} copied post short URL${unresolvedShortUrlCount === 1 ? "" : "s"} to a durable identity. No home-feed events were persisted.`
      );
    }
    const unresolvedPosts = unresolvedHomeFeedPostRows(resolvedRows);
    if (unresolvedPosts.length > 0) {
      const count = unresolvedPosts.length;
      // The row id alone (no post text) is enough to spot a LinkedIn markup change.
      throw new Error(
        `LinkedIn scraped ${count} post row${count === 1 ? "" : "s"} without a durable activity/share/ugcPost identity (first row id: ${String(unresolvedPosts[0].id).slice(0, 120)}). No partial home-feed batch was persisted.`
      );
    }

    const commentCoverage = summarizeHomeFeedCommentCoverage(resolvedRows);

    // Stamp the connection's engager setting on every event so the engager,
    // commenter, and replied-to rules can gate person creation on it.
    const events = buildHomeFeedEvents(resolvedRows, new Date()).map(
      (event) => ({
        ...event,
        metadata: {
          ...event.metadata,
          create_engager_people: createEngagerPeople,
        },
      })
    );
    if (events.length === 0) {
      throw new Error(
        "LinkedIn is logged in and returned feed rows, but no row combined usable content with a durable identity. Confirm that the paired browser is signed into LinkedIn and retry."
      );
    }

    // Capability gate: author/engager slugs need the `objectAll` scrape take. An
    // older extension can't produce it, so identity degrades to name-only.
    // Surface it in metadata (rather than failing) so a stale extension is
    // observable — events still flow, just without slugs.
    const objectAllSupported = homeFeedObjectAllSupported(resolvedRows);

    return {
      events,
      // The home feed exposes no stable per-post cursor (opaque token ids, no
      // timestamps), so there is nothing new to checkpoint — pass it through.
      checkpoint,
      metadata: {
        items_found: events.length,
        items_scraped: rows.length,
        scrolls_this_run: maxScrolls,
        backend: "extension-cs-scrape",
        object_all_supported: objectAllSupported,
        comment_threads_complete: commentCoverage.incomplete === 0,
        comment_threads_checked: commentCoverage.threads,
        comment_threads_incomplete: commentCoverage.incomplete,
        comment_threads_unsupported: commentCoverage.unsupported,
        comment_threads_timed_out: commentCoverage.timedOut,
        comment_coverage_details: commentCoverage.details,
        comments_expected: commentCoverage.expected,
        comments_collected: commentCoverage.collected,
      },
    };
  }

  private async syncUpdates(
    baseUrl: string,
    maxScrolls: number,
    checkpoint: LinkedInCheckpoint,
    dispatcher: ChromeActionDispatcher
  ): Promise<LinkedInSyncPage> {
    const postsUrl = `${baseUrl}/posts/`;
    const result = await extensionNetworkSync<LinkedInPost>({
      dispatcher,
      url: postsUrl,
      config: {
        interceptPatterns: [
          {
            regex: "voyager/api/graphql\\?variables=.*ORGANIZATION_MEMBER_FEED",
          },
          { regex: "voyager/api/graphql\\?variables=.*organizationalPageUrn" },
        ],
        allowedOrigins: ["linkedin.com", "*.linkedin.com"],
        maxScrolls,
        scrollDelayMs: 3000,
        responseTimeoutMs: 8000,
      },
      parseResponse: parseCompanyUpdates,
      checkAuth: (currentUrl) =>
        !currentUrl.includes("/login") && !currentUrl.includes("/authwall"),
    });

    const posts = filterPostsSinceCheckpoint(result.items, checkpoint);
    const events: EventEnvelope[] = posts.map((post) => ({
      origin_id: `li_post_${post.id}`,
      payload_text: post.text,
      author_name: post.author,
      occurred_at: post.publishedAt,
      origin_type: "post",
      source_url: `https://www.linkedin.com/feed/update/urn:li:activity:${post.id}`,
      score: calculateEngagementScore("linkedin", {
        upvotes: post.likes,
        reply_count: post.comments,
      }),
      metadata: {
        author_headline: post.authorHeadline,
        // Author identity for the `post` attribution. member_id (primary) when
        // Voyager exposed the actor's fsd_profile urn; slug is the soft identity.
        author_member_id: post.authorMemberId,
        author_linkedin_slug: post.authorSlug,
        ...(post.authorCompanySlug
          ? {
              author_company_slug: post.authorCompanySlug,
              author_company_url: companyPageUrl(post.authorCompanySlug),
            }
          : {}),
        likes: post.likes,
        comments: post.comments,
        shares: post.shares,
      },
    }));
    events.sort(
      (a, b) =>
        new Date(b.occurred_at).getTime() - new Date(a.occurred_at).getTime()
    );

    return {
      events,
      checkpoint: {
        ...checkpoint,
        last_post_id: posts[0]?.id ?? checkpoint.last_post_id,
        last_timestamp:
          events[0]?.occurred_at?.toISOString?.() ?? checkpoint.last_timestamp,
      },
      // No cookie persistence — auth lives in the user's signed-in Chrome,
      // not in our cookie cache.
      metadata: {
        items_found: events.length,
        items_skipped: result.items.length - posts.length,
        api_calls: result.apiCallCount,
        backend: "extension",
      },
    };
  }

  private async syncJobs(
    baseUrl: string,
    maxScrolls: number,
    checkpoint: LinkedInCheckpoint,
    dispatcher: ChromeActionDispatcher
  ): Promise<LinkedInSyncPage> {
    const jobsUrl = `${baseUrl}/jobs/`;
    const result = await extensionNetworkSync<LinkedInJob>({
      dispatcher,
      url: jobsUrl,
      config: {
        interceptPatterns: [
          { regex: "voyager/api/graphql.*jobPosting", flags: "i" },
          { regex: "voyager/api/search/dash/.*jobs", flags: "i" },
          { regex: "voyager/api/organization/.*jobs", flags: "i" },
        ],
        allowedOrigins: ["linkedin.com", "*.linkedin.com"],
        maxScrolls,
        scrollDelayMs: 3000,
        responseTimeoutMs: 8000,
      },
      parseResponse: parseJobListings,
      checkAuth: (currentUrl) =>
        !currentUrl.includes("/login") && !currentUrl.includes("/authwall"),
    });

    const seenIds = new Set<string>();
    const jobs = result.items.filter((j) => {
      if (!j.id || seenIds.has(j.id)) return false;
      seenIds.add(j.id);
      return true;
    });
    jobs.sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime());

    const events: EventEnvelope[] = jobs.map((job) => ({
      origin_id: `li_job_${job.id}`,
      payload_text: job.description ?? job.title,
      title: job.title,
      occurred_at: job.postedAt,
      origin_type: "job_posting",
      source_url: job.url,
      metadata: { location: job.location },
    }));

    return {
      events,
      checkpoint: {
        ...checkpoint,
        last_job_id: jobs[0]?.id ?? checkpoint.last_job_id,
        last_timestamp:
          jobs[0]?.postedAt?.toISOString?.() ?? checkpoint.last_timestamp,
      },
      metadata: {
        items_found: events.length,
        api_calls: result.apiCallCount,
        backend: "extension",
      },
    };
  }
}
