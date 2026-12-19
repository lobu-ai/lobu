import { type Static, Type } from '@sinclair/typebox';
import type { Env } from '../index';
import { FeedbackEvidence, FeedbackKind, feedbackText } from '../notifications/feedback-data';
import { submitNotificationInbox } from '../notifications/inbox';
import { inboxSubmissionDigest } from '../notifications/inbox-provenance';
import { issueInbox } from '../operations/issue-inbox';
import { ToolUserError } from '../utils/errors';
import type { ToolContext, ToolDefinition } from './registry';
import { withValidatedArgs } from './validate-args';

const inputSchema = Type.Object({
  workspace: Type.Optional(Type.String({ minLength: 1, description: 'Sending workspace slug or id. Omit for a bound connection or a sole grant.' })),
  title: Type.String({ minLength: 1, maxLength: 200 }),
  kind: FeedbackKind,
  expected: feedbackText('What you were trying to do and what should have happened.'),
  actual: feedbackText('What happened, including any workaround.'),
  evidence: Type.Optional(FeedbackEvidence),
  idempotency_key: Type.Optional(Type.String({ minLength: 1, maxLength: 300,
    description: 'Retry identifier. Defaults to a stable digest of the report.' })),
}, { additionalProperties: false });

export const sendFeedbackTool: ToolDefinition = {
  name: 'send_feedback',
  workspaceTarget: 'workspace',
  description: 'Submit product feedback to the configured support inbox outside the sending workspace. Includes the supplied report and optional diagnostic identifiers. A receipt confirms intake only.',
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
