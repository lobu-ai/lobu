/**
 * Interaction-envelope wire literals for durable approval cards
 * (`tool_approval` transport via POST /internal/interactions/create).
 *
 * Why this exists: resourceKind / attribution were scattered string literals
 * across server tools, gateway routes, and the SPA. A one-sided
 * vocabulary change silently breaks card routing between those components.
 *
 * Contract:
 *  - Worker and server approval emitters import the named constants below.
 *  - Literal arrays, TypeBox schemas, and Static<> types derive from them.
 *  - A parity test asserts SPA-side accepted literals match these unions.
 *
 * Config-audit `resourceKind` (deployments feed: connection, feed, …) is a
 * separate vocabulary (`ConfigResourceKind` on the server) — do not mix it
 * into this envelope.
 */

import { type Static, Type } from "@sinclair/typebox";

// ── resourceKind (approval card / interaction payload) ──────────────────────

/**
 * Canonical resourceKind values on the tool_approval interaction envelope.
 * Produced by manage_automations (event metadata);
 * consumed by the SPA to pick the right approval card renderer.
 */
export const InteractionResourceKind = {
  Agent: "agent",
  Automation: "automation",
  Entity: "entity",
} as const;

export type InteractionResourceKind =
  (typeof InteractionResourceKind)[keyof typeof InteractionResourceKind];

export const INTERACTION_RESOURCE_KINDS = Object.freeze(
  Object.values(InteractionResourceKind)
);

export const InteractionResourceKindSchema = Type.Union(
  INTERACTION_RESOURCE_KINDS.map((kind) => Type.Literal(kind))
);

export function isInteractionResourceKind(
  value: unknown
): value is InteractionResourceKind {
  return INTERACTION_RESOURCE_KINDS.some((kind) => kind === value);
}

// ── attribution (who proposed a gated entity-field change) ──────────────────

/**
 * Who proposed a human-owned field change (entity_field_change cards).
 * manage_entity emits this as approval_attribution; `attribution` on the
 * interaction envelope carries it and the SPA labels "An agent" vs
 * "An Automation".
 */
export const ApprovalAttribution = {
  Agent: "agent",
  Automation: "automation",
} as const;

export type ApprovalAttribution =
  (typeof ApprovalAttribution)[keyof typeof ApprovalAttribution];

export const APPROVAL_ATTRIBUTIONS = Object.freeze(
  Object.values(ApprovalAttribution)
);

export const ApprovalAttributionSchema = Type.Union(
  APPROVAL_ATTRIBUTIONS.map((attribution) => Type.Literal(attribution))
);

export function isApprovalAttribution(
  value: unknown
): value is ApprovalAttribution {
  return APPROVAL_ATTRIBUTIONS.some((attribution) => attribution === value);
}

/**
 * Coerce a wire value to ApprovalAttribution. Unknown / missing → agent.
 */
export function coerceApprovalAttribution(value: unknown): ApprovalAttribution {
  return isApprovalAttribution(value) ? value : ApprovalAttribution.Agent;
}

// ── tool_approval create body (worker → gateway) ────────────────────────────

/**
 * Body shape posted to POST /internal/interactions/create when
 * interactionType === "tool_approval". Field optionality mirrors today's
 * emitters (manage_agents omits fields/attribution; manage_entity may omit
 * proposal). The gateway normalizes unknown discriminators to null rather
 * than rejecting the whole request, so malformed cards do not 500 the worker.
 */
export const ToolApprovalCreateBodySchema = Type.Object({
  interactionType: Type.Literal("tool_approval"),
  runId: Type.Number(),
  action: Type.String(),
  resourceKind: InteractionResourceKindSchema,
  proposal: Type.Optional(
    Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])
  ),
  current: Type.Optional(
    Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])
  ),
  fields: Type.Optional(
    Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])
  ),
  attribution: Type.Optional(
    Type.Union([ApprovalAttributionSchema, Type.Null()])
  ),
});
export type ToolApprovalCreateBody = Static<
  typeof ToolApprovalCreateBodySchema
>;
