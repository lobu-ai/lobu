import type { ZObject } from "zapier-platform-core";
import { runScript } from "./mcp.js";

/*
 * REST hook plumbing for the New Memory trigger, in one module so that
 * aligning with the shipped contract touches only this file. It is coded
 * against two things that do not exist yet:
 *
 * - the outbound-webhook connector and its `deliver` action, whose shape is
 *   approved in docs/design/outbound-event-delivery.md Appendix B;
 * - a `memory.saved` workspace event. Today save_memory deliberately
 *   activates no workspace trigger (docs/AUTOMATIONS.md, "Automation-to-
 *   Automation chaining"), so this Automation would never run.
 *
 * Creating and deleting an Automation, and deleting a connection, also need
 * the mcp:admin scope and a workspace owner or admin.
 */

export const MEMORY_SAVED_EVENT = "memory.saved";
const CONNECTION_ID_PLACEHOLDER = "__LOBU_CONNECTION_ID__";

/** Code-only Automations run as an agent; one per workspace serves every Zap. */
const DELIVERY_AGENT = { agent_id: "zapier", name: "Zapier" };

/** Forwards each saved memory to Zapier as a pointer (Appendix A). */
const DELIVERY_SCRIPT = `export default async (ctx, client) => {
  for (const signal of ctx.trigger_signals) {
    await client.operations.execute({
      connection_id: ${CONNECTION_ID_PLACEHOLDER},
      operation_key: "deliver",
      input: { event_id: signal.event_id, name: "${MEMORY_SAVED_EVENT}" },
      idempotency_key: \`deliver:\${ctx.window.run_id}:\${signal.event_id}\`,
    });
  }
};`;

export interface NewMemorySubscription {
  workspace: string;
  connection_id: number;
  automation_id: string;
}

/**
 * Create an outbound-webhook connection that posts to Zapier's hook URL and
 * the Automation that feeds it. If the Automation cannot be created, the
 * connection is deleted again.
 */
export async function subscribeNewMemory(
  z: ZObject,
  workspace: string,
  targetUrl: string
): Promise<NewMemorySubscription> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const created = await runScript<Omit<NewMemorySubscription, "workspace">>(z, {
    tool: "run_sdk",
    title: "Send new memories to Zapier",
    input: {
      workspace,
      target_url: targetUrl,
      name: `Zapier: New Memory (${suffix})`,
      slug: `zapier-new-memory-${suffix}`,
      agent: DELIVERY_AGENT,
      event_type: MEMORY_SAVED_EVENT,
      script: DELIVERY_SCRIPT,
      placeholder: CONNECTION_ID_PLACEHOLDER,
    },
    body: `  const ws = await client.org(input.workspace);
  const created = await ws.connections.create({
    connector_key: "outbound-webhook",
    display_name: input.name,
    config: { url: input.target_url },
  });
  const connectionId = created?.connection?.id;
  if (typeof connectionId !== "number") {
    ctx.fail("Lobu did not create the outbound webhook connection.");
  }
  try {
    const { agents } = await ws.agents.list();
    if (!agents.some((agent) => agent.id === input.agent.agent_id)) {
      await ws.agents.create(input.agent);
    }
    const automation = await ws.automations.create({
      slug: input.slug,
      name: input.name,
      managed_agent_id: input.agent.agent_id,
      triggers: [{
        kind: "event",
        source: "workspace",
        event_types: [input.event_type],
        execution: "window",
        active_run: "queue",
      }],
      reaction_script: input.script.split(input.placeholder).join(String(connectionId)),
    });
    if (!automation.automation_id) {
      ctx.fail("Lobu is holding the Automation for approval. Approve it in Lobu, then turn the Zap on again.");
    }
    return { connection_id: connectionId, automation_id: automation.automation_id };
  } catch (error) {
    await ws.connections.delete(connectionId);
    throw error;
  }`,
  });
  return { workspace, ...created };
}

/** Delete the Automation first so nothing is sent to a deleted connection. */
export async function unsubscribeNewMemory(
  z: ZObject,
  subscription: NewMemorySubscription
): Promise<void> {
  await runScript(z, {
    tool: "run_sdk",
    title: "Stop sending new memories to Zapier",
    input: { ...subscription },
    body: `  const ws = await client.org(input.workspace);
  await ws.automations.delete({ automation_ids: [input.automation_id] });
  await ws.connections.delete(input.connection_id);
  return {};`,
  });
}
