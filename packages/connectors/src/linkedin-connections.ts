import {
  requireBrowser,
  type EventAttributionRule,
  type EventEnvelope,
  type SyncContext,
  type SyncResult,
} from "@lobu/connector-sdk";
import { LINKEDIN_IDENTITY } from "./linkedin-identity.js";
import {
  invokeLinkedInSource,
  linkedInSourceTab,
  savedLinkedInAccount,
  type LinkedInInboxCheckpoint,
} from "./linkedin-inbox.js";

/** List pages one run stores before handing the rest to the next run. */
const PAGES_PER_RUN = 10;
/**
 * An unfinished pass is resumed only while it is fresh. The list is ordered by
 * newest connection, so resuming an old one would skip everybody added since.
 */
const RESUME_WINDOW_MS = 60 * 60 * 1000;

export interface LinkedInConnectionsCheckpoint {
  account: string;
  /** List offset the pass continues from; absent once a pass has finished. */
  start?: number;
  /** When the unfinished pass began (ms). */
  started_at?: number;
}

interface ConnectionRow {
  member_id: string;
  slug: string | null;
  profile_url: string | null;
  name: string;
  headline: string | null;
  connected_at: number;
}

interface ConnectionsPage {
  account: string;
  rows: ConnectionRow[];
  /** Entries LinkedIn lists without a profile, such as closed accounts. */
  skipped: number;
  next: number | null;
}

/**
 * Link every connection to that person. The member id and slug match
 * equal-weight, so somebody already known by either is found, not duplicated.
 * A real contact, so mint on no match.
 */
export const LINKEDIN_CONNECTION_ATTRIBUTIONS: EventAttributionRule[] = [
  {
    role: "about",
    autoCreate: true,
    target: {
      entityType: "person",
      titlePath: "title",
      identities: [
        {
          namespace: LINKEDIN_IDENTITY.MEMBER_ID,
          eventPath: "metadata.member_id",
        },
        { namespace: LINKEDIN_IDENTITY.SLUG, eventPath: "metadata.slug" },
      ],
    },
    traits: {
      linkedin_headline: {
        eventPath: "metadata.headline",
        mergeStrategy: "overwrite",
      },
      linkedin_connected_at: {
        eventPath: "metadata.connected_at",
        mergeStrategy: "overwrite",
      },
      linkedin_url: {
        eventPath: "metadata.profile_url",
        mergeStrategy: "prefer_non_empty",
      },
    },
  },
];

function connectionEvent(row: ConnectionRow): EventEnvelope {
  const connectedAt = new Date(row.connected_at);
  return {
    // One item per member: a changed name, headline or profile link supersedes
    // the previous version, and an unchanged one stores nothing.
    origin_id: `li_connection_${row.member_id}`,
    origin_type: "connection",
    title: row.name,
    payload_text: row.headline ?? row.name,
    ...(row.profile_url ? { source_url: row.profile_url } : {}),
    occurred_at: connectedAt,
    metadata: {
      member_id: row.member_id,
      ...(row.slug ? { slug: row.slug } : {}),
      ...(row.profile_url ? { profile_url: row.profile_url } : {}),
      // Always present: an empty value clears a headline the person removed.
      headline: row.headline ?? "",
      connected_at: connectedAt.toISOString(),
    },
  };
}

/**
 * Store the signed-in member's 1st-degree connections, newest first, as
 * LinkedIn's own connection list shows them. It opens no profiles. Each pass
 * reads the whole list; a long one continues in the next run.
 */
export async function syncLinkedInConnections(
  ctx: SyncContext<LinkedInInboxCheckpoint, unknown>
): Promise<SyncResult> {
  const expectedAccount = savedLinkedInAccount(ctx);
  const browser = requireBrowser(ctx);
  const tabId = await linkedInSourceTab(browser);
  const prior = ctx.checkpoint?.linkedin_connections;
  const resuming =
    prior?.start !== undefined &&
    prior.started_at !== undefined &&
    Date.now() - prior.started_at < RESUME_WINDOW_MS;
  const startedAt = resuming ? (prior.started_at as number) : Date.now();
  let start = resuming ? (prior.start as number) : 0;
  let found = 0;
  let skipped = 0;
  let done = false;
  for (let page = 0; page < PAGES_PER_RUN; page++) {
    const result = await invokeLinkedInSource<ConnectionsPage>(
      browser,
      tabId,
      "connections",
      { expected_account: expectedAccount, start }
    );
    if (prior && prior.account !== result.account)
      throw new Error(
        "LinkedIn connections checkpoint belongs to another account; reconnect this source"
      );
    found += result.rows.length;
    skipped += result.skipped;
    const checkpoint: LinkedInConnectionsCheckpoint =
      result.next === null
        ? { account: result.account }
        : { account: result.account, start: result.next, started_at: startedAt };
    await ctx.commit(result.rows.map(connectionEvent), {
      linkedin_connections: checkpoint,
    });
    done = result.next === null;
    if (result.next === null) break;
    start = result.next;
  }
  // A thousand newest connections include visible people, so a pass that opens
  // without one means LinkedIn moved the profile. The offset is already stored,
  // so a retry continues past entries that really are closed. A list read to its
  // end completes and reports what it skipped.
  if (!done && !resuming && !found)
    throw new Error(
      "LinkedIn listed connections without any visible profile; the connection list format may have changed"
    );
  return {
    status: done ? "complete" : "more",
    metadata: { items_found: found, items_skipped: skipped },
  };
}
