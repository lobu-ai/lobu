/** Shared between the approval adapter and Gmail's send-time check. */
import type { HttpClient } from '@lobu/connector-sdk';
import { InputError } from './action-refusal';

const BASE_URL = 'https://www.googleapis.com/gmail/v1/users/me';
type ReplyReader = Pick<HttpClient, 'json'>;
interface GmailMessage {
  id: string;
  internalDate: string;
  labelIds?: string[];
  payload: { headers?: { name: string; value: string }[] };
}

export const isSentMessage = (message: GmailMessage): boolean =>
  (message.labelIds ?? []).includes('SENT');
export const isDraftMessage = (message: GmailMessage): boolean =>
  (message.labelIds ?? []).includes('DRAFT');

function getHeader(message: GmailMessage, name: string) {
  return message.payload.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value;
}

export interface ApprovedGmailReply {
  input: Record<string, unknown>;
  review: Record<string, string>;
}

export async function resolveGmailReply(http: ReplyReader, input: Record<string, unknown>) {
  const { thread_id, body, to, cc } = input;
  if (typeof thread_id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(thread_id) ||
      typeof body !== 'string' || !body ||
      (to !== undefined && typeof to !== 'string') || (cc !== undefined && typeof cc !== 'string')) {
    throw new InputError('Invalid Gmail reply input.');
  }
  const { emailAddress: from } = await http.json<{ emailAddress: string }>(`${BASE_URL}/profile`);
  const headers = gmailReplyHeaders(await loadReplyThread(http, thread_id), { to });
  const parent = headers.parentId;
  if (!from || typeof from !== 'string' || !parent ||
      [from, headers.to, cc ?? '', headers.subject, headers.inReplyTo ?? ''].some(value => /[\r\n]/.test(value))) {
    throw new Error('Gmail did not return valid reply headers.');
  }
  return {
    review: { from, to: headers.to, cc: cc ?? '', thread_id, parent_message_id: parent, subject: headers.subject, body },
    headers,
  };
}

/** The thread's messages with just the headers a reply is derived from. */
export async function loadReplyThread(http: ReplyReader, threadId: string): Promise<GmailMessage[]> {
  const params = new URLSearchParams({ format: 'metadata' });
  for (const header of ['Subject', 'From', 'Reply-To', 'Message-ID', 'References', 'In-Reply-To']) {
    params.append('metadataHeaders', header);
  }
  const thread = await http.json<{ id: string; messages: GmailMessage[] }>(
    `${BASE_URL}/threads/${encodeURIComponent(threadId)}?${params}`
  );
  if (thread.id !== threadId || !thread.messages?.length) throw new Error('Gmail returned a thread without messages');
  return thread.messages;
}

/**
 * Reply headers for a new message in a thread, derived from its newest
 * incoming message (neither DRAFT nor SENT) so Gmail and the recipient's
 * client thread it: In-Reply-To names that message and References extends
 * its chain (RFC 5322 3.6.4). A thread the mailbox only wrote to threads on
 * its newest sent message, but then has nobody to default the recipient to.
 * Explicit `to`/`subject` win over the derived ones.
 */
export function gmailReplyHeaders(
  messages: GmailMessage[],
  explicit: { to?: string; subject?: string }
): { parentId?: string; to: string; subject: string; inReplyTo?: string; references?: string[] } {
  const delivered = [...messages]
    .filter((message) => !isDraftMessage(message))
    .sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
  const incoming = delivered.filter((message) => !isSentMessage(message)).at(-1);
  const parent = incoming ?? delivered.at(-1);

  const to = explicit.to || (incoming && (getHeader(incoming, 'Reply-To') || getHeader(incoming, 'From')));
  if (!to) throw new InputError('The thread has no incoming message to reply to; pass `to` explicitly.');

  // Gmail's API returns payload header values already RFC 2047-decoded and
  // unfolded (a raw folded `=?UTF-8?B?...?=` Subject arrives as one line of
  // plain text), so the inherited subject needs no decoding before re-encoding.
  const original = (parent && getHeader(parent, 'Subject')) || '';
  const subject = explicit.subject
    || (original.trim().slice(0, 3).toLowerCase() === 're:' ? original : `Re: ${original}`);

  const messageId = parent && getHeader(parent, 'Message-ID');
  if (!messageId) return { parentId: parent?.id, to, subject };
  // A parent without References but with a single In-Reply-To id starts the chain from it.
  const prior = getHeader(parent, 'References') || getHeader(parent, 'In-Reply-To') || '';
  // Message-IDs in References are whitespace-separated and may arrive folded.
  const chain = new Set([...prior.split(/\s+/), messageId].filter(Boolean));
  return { parentId: parent?.id, to, subject, inReplyTo: messageId, references: [...chain] };
}

/** Approval is selected by workspace policy. Only the reply operation needs
 * to resolve its recipient and parent before presenting the decision. */
export const gmailReplyReview = {
  connectorKey: 'google.gmail',
  operationKey: 'reply',
  async resolve(http: ReplyReader, input: Record<string, unknown>) {
    return (await resolveGmailReply(http, input)).review;
  },
  dispatch(input: Record<string, unknown>, review: Record<string, string>) {
    return { approved_reply: { input, review } };
  },
};
