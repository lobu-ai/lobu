// biome-ignore-all format: stays compact for the landing-page code panel
import { ConnectorRuntime, type SyncContext } from "@lobu/connector-sdk";

interface Checkpoint { last_modified: string }
interface Opportunity { Id: string; Name: string; StageName: string; LastModifiedDate: string }

export default class SalesforcePipelineConnector extends ConnectorRuntime<Checkpoint> {
  readonly definition = {
    key: "salesforce-pipeline",
    name: "Salesforce pipeline",
    version: "1.1.1",
    authSchema: { methods: [{
      type: "oauth" as const, provider: "salesforce", requiredScopes: ["api", "refresh_token"],
      authorizationUrl: "https://login.salesforce.com/services/oauth2/authorize", tokenUrl: "https://login.salesforce.com/services/oauth2/token",
    }] },
    feeds: { opportunities: { key: "opportunities", name: "Opportunities", sync: (ctx: SyncContext<Checkpoint>) => this.syncFeed(ctx) } },
  };

  private async syncFeed(ctx: SyncContext<Checkpoint>) {
    let last_modified = ctx.checkpoint?.last_modified ?? "2000-01-01T00:00:00Z";
    // >= re-reads the last row, so rows that share its timestamp are never skipped.
    const q = `SELECT Id,Name,StageName,LastModifiedDate FROM Opportunity WHERE LastModifiedDate >= ${new Date(last_modified).toISOString()} ORDER BY LastModifiedDate ASC, Id ASC`;
    let path: string | undefined = `/services/data/v60.0/query?q=${encodeURIComponent(q)}`;
    while (path) {
      const r: Response = await fetch(`${ctx.config.instance_url}${path}`, { headers: { Authorization: `Bearer ${ctx.credentials?.accessToken}` } });
      if (!r.ok) throw new Error(`Salesforce ${r.status}: ${await r.text()}`);
      const page = (await r.json()) as { records: Opportunity[]; nextRecordsUrl?: string };
      last_modified = page.records.at(-1)?.LastModifiedDate ?? last_modified;
      await ctx.commit(page.records.map((o) => ({
          origin_id: o.Id,
          origin_type: "opportunity_updated",
          title: `${o.Name} → ${o.StageName}`,
          payload_text: `${o.Name} moved to ${o.StageName}`,
          occurred_at: new Date(o.LastModifiedDate),
        })), { last_modified });
      path = page.nextRecordsUrl;
    }
    return { status: 'complete' as const };
  }

  async execute() {
    return { success: false, error: "no actions" };
  }
}
