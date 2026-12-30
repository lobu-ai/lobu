// biome-ignore-all format: stays compact for the landing-page code panel
import { ConnectorRuntime, type RuntimeConnectorDefinition, type EventEnvelope, type SyncContext, type SyncResult } from "@lobu/connector-sdk";

interface StripeCharge { id: string; amount: number; currency: string; created: number; refunded: boolean }
/** `newest` and `starting_after` are set only while older pages are still to be read. */
interface Checkpoint { last_created: number; newest?: number; starting_after?: string }

export default class StripeChargesConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: "stripe-charges",
    name: "Stripe charges",
    version: "1.1.1",
    // Stripe secret key collected per connection; exposed to sync() as ctx.config.secret_key.
    authSchema: { methods: [{ type: "env_keys", fields: [{ key: "secret_key", label: "Stripe secret key", secret: true, required: true }] }] },
    feeds: { charges: { key: "charges", name: "Charges", sync: (ctx) => this.syncFeed(ctx) } },
  };

  private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
    const saved = (ctx.checkpoint ?? {}) as Partial<Checkpoint>;
    const since = saved.last_created ?? 0;
    let { newest = since, starting_after } = saved;
    // Stripe lists newest first, so last_created moves only after the oldest page is stored.
    for (;;) {
      const r = await fetch(`https://api.stripe.com/v1/charges?limit=100&created[gt]=${since}${starting_after ? `&starting_after=${starting_after}` : ""}`, {
        headers: { Authorization: `Bearer ${String(ctx.config.secret_key ?? "")}` },
      });
      if (!r.ok) throw new Error(`Stripe ${r.status}: ${await r.text()}`);
      const { data, has_more } = (await r.json()) as { data: StripeCharge[]; has_more: boolean };
      newest = Math.max(newest, ...data.map((c) => c.created));
      starting_after = data.at(-1)?.id;
      const events: EventEnvelope[] = data.map((c) => ({
        origin_id: c.refunded ? `${c.id}:refund` : c.id,
        origin_type: c.refunded ? "charge_refunded" : "charge_succeeded",
        title: `${c.refunded ? "Refund" : "Charge"} — ${(c.amount / 100).toFixed(2)} ${c.currency.toUpperCase()}`,
        payload_text: `${c.refunded ? "Refund" : "Charge"} of ${(c.amount / 100).toFixed(2)} ${c.currency.toUpperCase()} (stripe id ${c.id})`,
        source_url: `https://dashboard.stripe.com/payments/${c.id}`,
        occurred_at: new Date(c.created * 1000),
      }));
      await ctx.commit(events, (has_more ? { last_created: since, newest, starting_after } : { last_created: newest }) satisfies Checkpoint);
      if (!has_more) return { status: 'complete' };
    }
  }

  async execute() {
    return { success: false, error: "no actions" };
  }
}
