import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

type ResourceLink = Extract<
  CallToolResult['content'][number],
  { type: 'resource_link' }
>;

type AttachmentRecord = {
  artifact_id?: unknown;
  filename?: unknown;
  mime_type?: unknown;
  size_bytes?: unknown;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function runAttachmentResourceUri(runId: number, index: number): string {
  return `lobu://run/${runId}/attachment/${index}`;
}

function eventAttachmentResourceUri(eventId: number, index: number): string {
  return `lobu://event/${eventId}/attachment/${index}`;
}

function resourceLinksForAttachments(
  uriForIndex: (index: number) => string,
  attachments: unknown
): ResourceLink[] {
  if (!Array.isArray(attachments)) return [];

  return attachments.flatMap((raw, index) => {
    if (!isRecord(raw)) return [];
    const attachment = raw as AttachmentRecord;
    if (
      typeof attachment.artifact_id !== 'string' ||
      typeof attachment.mime_type !== 'string'
    ) {
      return [];
    }
    const name =
      typeof attachment.filename === 'string' && attachment.filename.trim()
        ? attachment.filename
        : `attachment-${index + 1}`;
    const size = nonNegativeInteger(attachment.size_bytes);
    return [
      {
        type: 'resource_link' as const,
        uri: uriForIndex(index),
        name,
        mimeType: attachment.mime_type,
        ...(size !== null ? { size } : {}),
      },
    ];
  });
}

function resourceLinksForRunOutput(runId: number, output: unknown): ResourceLink[] {
  if (!isRecord(output)) return [];
  return resourceLinksForAttachments(
    (index) => runAttachmentResourceUri(runId, index),
    output.attachments
  );
}

function resourceLinksForKnowledgeRead(value: Record<string, unknown>): ResourceLink[] {
  if (!Array.isArray(value.content)) return [];

  return value.content.flatMap((raw) => {
    if (!isRecord(raw)) return [];
    const eventId = positiveInteger(raw.id);
    if (eventId === null) return [];
    return resourceLinksForAttachments(
      (index) => eventAttachmentResourceUri(eventId, index),
      raw.attachments
    );
  });
}

/**
 * Recognize resource-bearing ClientSDK return values and expose materialized
 * attachments as MCP resource links. Links use Lobu-owned stable ids, never
 * ephemeral signed download URLs.
 */
function resourceLinksForSdkLeaf(value: unknown): ResourceLink[] {
  if (!isRecord(value)) return [];

  if (value.action === 'execute' && value.status === 'completed') {
    const runId = positiveInteger(value.run_id);
    return runId === null ? [] : resourceLinksForRunOutput(runId, value.output);
  }

  if (value.action === 'get_run' && isRecord(value.run)) {
    const runId = positiveInteger(value.run.id);
    return runId === null
      ? []
      : resourceLinksForRunOutput(runId, value.run.output);
  }

  return resourceLinksForKnowledgeRead(value);
}

export function mcpResourceLinksForSdkReturnValue(value: unknown): ResourceLink[] {
  const links = new Map<string, ResourceLink>();
  const seen = new Set<object>();
  let visited = 0;
  function visit(current: unknown, depth: number): void {
    if (depth > 8 || visited >= 1_000 || links.size >= 64) return;
    visited++;
    if (!current || typeof current !== 'object' || seen.has(current)) return;
    seen.add(current);
    const own = resourceLinksForSdkLeaf(current);
    if (own.length > 0) {
      for (const link of own) {
        if (links.size >= 64) break;
        links.set(link.uri, link);
      }
      return;
    }
    for (const child of Object.values(current)) {
      visit(child, depth + 1);
      if (visited >= 1_000 || links.size >= 64) break;
    }
  }
  visit(value, 0);
  return [...links.values()];
}
