// biome-ignore-all format: stays compact for the landing-page code panel
import { ConnectorRuntime, type SyncContext } from "@lobu/connector-sdk";

export default class ShopifyOrdersConnector extends ConnectorRuntime {
  readonly definition = {
    key: "shopify-orders",
    name: "Shopify orders",
    version: "1.1.1",
    authSchema: { methods: [{ type: "env_keys" as const, fields: [{ key: "access_token", secret: true }] }] },
    feeds: { orders: { key: "orders", name: "Order updates", sync: (ctx: SyncContext) => this.syncFeed(ctx) } },
  };

  private async syncFeed(ctx: SyncContext) {
    let since: string = (ctx.checkpoint as any)?.updated_at_min ?? "2000-01-01T00:00:00Z";
    let url: string | undefined = `https://${ctx.config.shop}/admin/api/2024-10/orders.json?status=any&order=updated_at+asc&updated_at_min=${encodeURIComponent(since)}&limit=100`;
    while (url) {
      const r: Response = await fetch(url, { headers: { "X-Shopify-Access-Token": String(ctx.config.access_token ?? "") } });
      if (!r.ok) throw new Error(`Shopify ${r.status}: ${await r.text()}`);
      const orders: any[] = ((await r.json()) as any).orders ?? [];
      since = orders.at(-1)?.updated_at ?? since;
      await ctx.commit(orders.map((o) => ({
          origin_id: `${o.id}:${o.updated_at}`,
          origin_type: "order_updated",
          title: `Order ${o.name} — ${o.fulfillment_status ?? "unfulfilled"}`,
          payload_text: `Order ${o.name} is ${o.fulfillment_status ?? "unfulfilled"}`,
          source_url: `https://${ctx.config.shop}/admin/orders/${o.id}`,
          occurred_at: new Date(o.updated_at),
        })), { updated_at_min: since });
      url = r.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    }
    return { status: 'complete' as const };
  }

  async execute() {
    return { success: false, error: "no actions" };
  }
}
