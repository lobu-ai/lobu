// biome-ignore-all format: stays compact for the landing-page code panel
import { ConnectorRuntime, type SyncContext } from "@lobu/connector-sdk";

export default class DiscoursePostsConnector extends ConnectorRuntime {
  readonly definition = {
    key: "discourse-posts",
    name: "Discourse posts",
    version: "1.1.1",
    authSchema: { methods: [{ type: "env_keys" as const, fields: [{ key: "api_key", secret: true }] }] },
    feeds: { posts: { key: "posts", name: "Forum posts", sync: (ctx: SyncContext) => this.syncFeed(ctx) } },
  };

  private async latest(ctx: SyncContext, before?: number): Promise<any[]> {
    const r = await fetch(`${ctx.config.base_url}/posts.json${before ? `?before=${before}` : ""}`, {
      headers: ctx.config.api_key ? { "Api-Key": String(ctx.config.api_key) } : {},
    });
    if (!r.ok) throw new Error(`Discourse ${r.status}: ${await r.text()}`);
    return ((await r.json()) as any).latest_posts ?? [];
  }

  private async syncFeed(ctx: SyncContext) {
    let cursor: number = (ctx.checkpoint as any)?.last_post_id ?? 0;
    const newest = Math.max(cursor, ...(await this.latest(ctx)).map((p) => p.id));
    // Walk up 50 ids at a time; a window of deleted or hidden posts is empty but still passed.
    for (let page = 0; cursor < newest && page < 20; page++) {
      const end = Math.min(cursor + 50, newest);
      // Discourse's before is exclusive; include the last id before advancing past it.
      const posts = (await this.latest(ctx, end + 1)).filter((p) => p.id > cursor).sort((a, b) => a.id - b.id);
      cursor = end;
      await ctx.commit(posts.map((p) => ({
          origin_id: String(p.id),
          origin_type: "post_created",
          title: p.topic_title ?? `Post by ${p.username}`,
          payload_text: p.raw ?? p.cooked ?? `Post by ${p.username}`,
          author_name: p.username,
          source_url: `${ctx.config.base_url}/t/${p.topic_slug}/${p.topic_id}/${p.id}`,
          occurred_at: new Date(p.created_at),
        })), { last_post_id: cursor });
    }
    return { status: cursor < newest ? 'more' as const : 'complete' as const };
  }

  async execute() {
    return { success: false, error: "no actions" };
  }
}
