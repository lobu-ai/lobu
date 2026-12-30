/**
 * A Slack chat turn's credential and MCP session, as production builds them:
 * the turn mint, then the gateway's internal MCP hop.
 */

import { mintGatewayMcpToken, type MessagePayload } from '@lobu/core';
import { mintTurnToken } from '../../gateway/orchestration/agent-turn-producer';
import { insertAgentTurnRun } from './test-fixtures';
import { post } from './test-helpers';

export const DIRECT_AUTH = { 'X-Lobu-Memory-Direct-Auth': '1' };

export interface ChatEvidence {
  /** Structured DM flag the bridge stamps (`platformMetadata.isDirect`). */
  isDirect?: boolean;
  /** The platform's same-tenant verdict (`platformMetadata.senderVouched`). */
  senderVouched?: boolean;
}

export interface SlackThread {
  agentId: string;
  /** Native Slack team id. */
  teamId: string;
  channel: string;
  threadId: string;
  connectionId: string;
}

/** A Slack chat message exactly as the Chat SDK bridge enqueues it. */
export function slackChatMessage(
  thread: SlackThread,
  organizationId: string,
  sender: string,
  evidence: ChatEvidence = {},
  messageId = thread.threadId
): MessagePayload {
  const conversationId = `slack:${thread.channel}:${thread.threadId}`;
  return {
    userId: sender,
    conversationId,
    messageId,
    channelId: `slack:${thread.channel}`,
    // The bridge's top-level team is a worker routing key, not the native
    // Slack team; the native one rides platformMetadata.
    teamId: `slack:${thread.teamId}`,
    agentId: thread.agentId,
    organizationId,
    botId: 'slack',
    platform: 'slack',
    messageText: 'synthetic chat message',
    platformMetadata: {
      connectionId: thread.connectionId,
      teamId: thread.teamId,
      senderId: sender,
      responseThreadId: conversationId,
      ...evidence,
    },
    agentOptions: {},
  } as MessagePayload;
}

/** Store an agent turn for `message` and mint the credential its MCP hop carries. */
export async function chatTurnGatewayToken(message: MessagePayload): Promise<string> {
  const token = mintGatewayMcpToken(await mintTurnToken(message, await insertAgentTurnRun(message)));
  if (!token) throw new Error('chat turn token did not verify');
  return token;
}

/** Open an MCP session; `body` holds the refusal when the status is not 200. */
export async function openTurnSession(
  orgSlug: string,
  token: string,
  headers: Record<string, string> = DIRECT_AUTH
): Promise<{ status: number; sessionId: string | null; body: any }> {
  const response = await post(`/mcp/${orgSlug}`, {
    body: {
      jsonrpc: '2.0',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'chat-turn', version: '1.0.0' } },
      id: 0,
    },
    token,
    headers,
  });
  const sessionId = response.headers.get('mcp-session-id');
  const body = response.status === 200 ? null : await response.json();
  if (sessionId) {
    await post(`/mcp/${orgSlug}`, {
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      token,
      headers: { ...headers, 'mcp-session-id': sessionId },
    });
  }
  return { status: response.status, sessionId, body };
}
