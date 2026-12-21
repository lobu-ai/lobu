/**
 * The report data `send_feedback` sends to the deployment's issue inbox
 * (`LOBU_ISSUE_INBOX`). Any inbox named there must accept this data: its
 * published `metadataSchema` declares these properties with these limits and
 * may add optional fields of its own, which only `notifications.submit` sends.
 * The receiver still validates every report against its own schema.
 *
 * TypeBox only, with no server runtime imports, so an in-tree inbox config can
 * declare the same properties.
 */
import { Type } from '@sinclair/typebox';

export const FEEDBACK_KINDS = ['bug', 'inconsistency', 'feature', 'docs'] as const;

export const FEEDBACK_KIND_DESCRIPTION =
  'bug: Lobu failed. inconsistency: Lobu contradicts its docs or another surface. feature: a capability you needed is missing. docs: guidance is missing or wrong.';

/** `kind` as JSON Schema `enum`, the form a published inbox schema declares. */
export const FEEDBACK_KIND_ENUM = { enum: [...FEEDBACK_KINDS], description: FEEDBACK_KIND_DESCRIPTION };

/** `kind` as a union of literals, which the TypeBox compiler validates. */
export const FeedbackKind = Type.Union(FEEDBACK_KINDS.map((kind) => Type.Literal(kind)), {
  description: FEEDBACK_KIND_DESCRIPTION,
});

/** `expected` and `actual`. */
export const feedbackText = (description?: string) =>
  Type.String({ minLength: 1, maxLength: 1000, ...(description ? { description } : {}) });

export const FeedbackEvidence = Type.Object(
  {
    run_ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 20 })),
    failure_fingerprint: Type.Optional(
      Type.String({ pattern: '^[0-9a-f]{32}$', description: 'failure_fingerprint from a failed operation run.' }),
    ),
    error_code: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_]{1,64}$' })),
  },
  { additionalProperties: false },
);

/** The properties `send_feedback` always sends; the receiver must require no others. */
export const FEEDBACK_REQUIRED = ['kind', 'expected', 'actual'];
