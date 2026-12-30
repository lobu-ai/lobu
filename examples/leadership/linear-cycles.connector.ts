// biome-ignore-all format: stays compact for the landing-page code panel
import { ConnectorRuntime, type SyncContext } from "@lobu/connector-sdk";

const QUERY = `query($t:ID!,$a:DateTimeOrDuration!,$c:String){issues(first:100,after:$c,filter:{team:{id:{eq:$t}},updatedAt:{gt:$a},cycle:{isActive:{eq:true}}},orderBy:updatedAt){nodes{id identifier title url updatedAt state{name}}pageInfo{hasNextPage endCursor}}}`;

export default class LinearCyclesConnector extends ConnectorRuntime {
  readonly definition = {
    key: "linear-cycles",
    name: "Linear cycles",
    version: "1.1.1",
    authSchema: { methods: [{
      type: "oauth" as const, provider: "linear", requiredScopes: ["read"],
      authorizationUrl: "https://linear.app/oauth/authorize", tokenUrl: "https://api.linear.app/oauth/token",
    }] },
    feeds: { cycle_issues: { key: "cycle_issues", name: "Cycle issues", sync: (ctx: SyncContext) => this.syncFeed(ctx) } },
  };

  private async syncFeed(ctx: SyncContext) {
    const since: string = (ctx.checkpoint as any)?.updated_at ?? "2000-01-01T00:00:00Z";
    let newest = since;
    let after: string | undefined;
    do {
      const r = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.credentials?.accessToken}` },
        body: JSON.stringify({ query: QUERY, variables: { t: ctx.config.team_id, a: since, c: after } }),
      });
      if (!r.ok) throw new Error(`Linear ${r.status}: ${await r.text()}`);
      const { data, errors } = (await r.json()) as any;
      if (errors) throw new Error(`Linear: ${JSON.stringify(errors)}`);
      const issues: any[] = data.issues.nodes;
      for (const i of issues) if (i.updatedAt > newest) newest = i.updatedAt;
      after = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : undefined;
      // Pages run newest to oldest, so the cursor moves only once the last one is stored.
      await ctx.commit(issues.map((i) => ({
          origin_id: `${i.id}:${i.state.name}`,
          origin_type: "issue_state_changed",
          title: `${i.identifier} ${i.title} → ${i.state.name}`,
          payload_text: `${i.identifier} ${i.title} is now ${i.state.name}`,
          source_url: i.url,
          occurred_at: new Date(i.updatedAt),
        })), after ? null : { updated_at: newest });
    } while (after);
    return { status: 'complete' as const };
  }

  async execute() {
    return { success: false, error: "no actions" };
  }
}
