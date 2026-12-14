import { type Static, Type } from '@sinclair/typebox';
import type { Env } from '../index';
import { submitNotificationInbox } from '../notifications/inbox';
import { inboxSubmissionDigest } from '../notifications/inbox-provenance';
import { issueInbox } from '../operations/issue-inbox';
import { ToolUserError } from '../utils/errors';
import type { ToolContext, ToolDefinition } from './registry';
import { withValidatedArgs } from './validate-args';

const inputSchema = Type.Object({
  workspace: Type.Optional(Type.String({ minLength: 1, description: 'Sending workspace slug or id. Omit for a bound connection or a sole grant.' })),
  title: Type.String({ minLength: 1, maxLength: 200 }),
  kind: Type.Union([Type.Literal('bug'), Type.Literal('inconsistency'), Type.Literal('feature'), Type.Literal('docs')]),
  expected: Type.String({ minLength: 1, maxLength: 1000, description: 'What you were trying to do and what should have happened.' }),
  actual: Type.String({ minLength: 1, maxLength: 1000, description: 'What happened, including any workaround.' }),
  evidence: Type.Optional(Type.Object({
    run_ids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 20 })),
    failure_fingerprint: Type.Optional(Type.String({ pattern: '^[0-9a-f]{32}$' })),
    error_code: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_]{1,64}$' })),
  }, { additionalProperties: false })),
  idempotency_key: Type.Optional(Type.String({ minLength: 1, maxLength: 300,
    description: 'Defaults to a stable digest of the report. Reuse the same key and content on retry.' })),
}, { additionalProperties: false });

export const sendFeedbackTool: ToolDefinition = {
  name: 'send_feedback',
  workspaceTarget: 'workspace',
  description: 'Send Lobu product feedback about a bug, inconsistent result, missing capability or documentation gap to the configured issue inbox. Show the exact report first and send only with user approval or explicit unattended authorization. Omit secrets, private content and personal details. A receipt confirms intake only.',
  inputSchema,
  outputSchema: Type.Object({ status: Type.Literal('received'), receipt: Type.String() }),
  annotations: { title: 'Send feedback', readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
  securityScopes: ['mcp:write'],
  handler: withValidatedArgs('send_feedback', inputSchema, async (args: Static<typeof inputSchema>, _env: Env, ctx: ToolContext) => {
    const target = issueInbox();
    if (!target) throw new ToolUserError('No issue inbox is configured', 404, 'NOT_FOUND');
    const { workspace: _workspace, title, idempotency_key, ...data } = args;
    // The inbox scopes this producer key to the authenticated sender and destination.
    return submitNotificationInbox({
      ...target, title, data,
      idempotency_key: idempotency_key ?? inboxSubmissionDigest({ title, data }),
    }, ctx);
  }),
};
