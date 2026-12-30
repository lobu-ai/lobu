/** Pieces shared by the connectors that run commands over an os.shell connection. */
import type { ActionContext, ActionDefinition, ActionResult } from '@lobu/connector-sdk';

/** Shell only transports argv; quoting is the injection boundary. */
export function quoteShellArg(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0'))
    throw new Error('Expected a string without NUL bytes');
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function action(
  key: string,
  name: string,
  description: string,
  kind: 'read' | 'write',
  properties: Record<string, unknown> = {},
  required: string[] = [],
  schemaExtras: Record<string, unknown> = {},
): ActionDefinition {
  return {
    key,
    name,
    description,
    kind,
    inputSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
      ...schemaExtras,
    },
    annotations: {
      destructiveHint: kind === 'write',
      openWorldHint: kind === 'write',
      idempotentHint: kind === 'read',
    },
  };
}

/** The configured os.shell connection and the way to run on it, or the failure to return. */
export function shellConnection(
  ctx: ActionContext,
): ActionResult | { connectionId: number; operations: NonNullable<ActionContext['operations']> } {
  const { operations } = ctx;
  if (!operations)
    return {
      success: false,
      error:
        'This Lobu host does not support connector operation delegation. Update the Lobu server.',
    };
  const connectionId = ctx.config.shell_connection_id;
  if (typeof connectionId !== 'number' || !Number.isSafeInteger(connectionId) || connectionId < 1)
    return {
      success: false,
      error: 'Configure shell_connection_id with an existing os.shell connection.',
      error_code: 'PRECONDITION_FAILED',
    };
  return { connectionId, operations };
}
