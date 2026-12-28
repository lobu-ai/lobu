import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { PollResponse } from '@lobu/core/contracts/worker/protocol';
import { executeAgentTurnRun } from '../../daemon/agent-turn.js';
import type { ExecutorClient } from '../../daemon/client.js';
import type { ExecutorConfig } from '../../daemon/executor.js';

/** A PDF with one page per content stream, drawn in Helvetica (F1) and a Japanese font (F2). */
function pdf(...pages: string[]): string {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${6 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    // Names a predefined character map and embeds nothing, as many Japanese PDFs do.
    '<< /Type /Font /Subtype /Type0 /BaseFont /Ryumin-Light /Encoding /90ms-RKSJ-H /DescendantFonts [5 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Ryumin-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> >>',
    ...pages.flatMap((content, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${7 + i * 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1').toString('base64');
}

const line = (text: string) => `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;

test('the agent reads the text of its PDF attachments', async () => {
  const files = [
    { name: 'report.pdf', data: pdf(line('Revenue was 4200'), line('Costs were 3100')) },
    // Same name as the first, and only a drawn box: a scan has no text layer.
    { name: 'report.pdf', data: pdf('72 72 100 100 re f') },
    // The user's own file sits where the first PDF's text would go.
    { name: 'report.pdf.txt', data: Buffer.from('my own notes').toString('base64') },
    { name: 'damaged.pdf', data: Buffer.from('%PDF-1.4\nnothing else').toString('base64') },
    // 契約 ("contract") in Shift JIS.
    { name: 'japanese.pdf', data: pdf('BT /F2 12 Tf 72 720 Td <8C5F96F1> Tj ET') },
    // The second page alone is over the limit, so only the first is kept.
    { name: 'huge.pdf', data: pdf(line('Summary'), `${line('x'.repeat(90))}\n`.repeat(36_000)) },
  ];
  const command = "cd /workspace/input && ls && tail -n +1 'report.pdf (2).txt' report.pdf.txt japanese.pdf.txt";
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(Buffer.concat(chunks).toString());
    const choice = requests.length === 1
      ? { index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] }, finish_reason: 'tool_calls' }
      : { index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' };
    res.setHeader('content-type', 'text/event-stream');
    res.end(`data: ${JSON.stringify({ id: 'synthetic', object: 'chat.completion.chunk', created: 1, model: 'synthetic', choices: [choice] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const gateway = `http://127.0.0.1:${address.port}`;
    const outcome = await executeAgentTurnRun(
      {
        id: 'synthetic-worker',
        heartbeat: async () => ({ continue: true }),
        completeAgentTurn: async (request: { status: string }) => ({ ok: true, status: request.status }),
      } as unknown as ExecutorClient,
      {
        run_id: 1,
        run_type: 'agent_turn',
        credentials: { provider: 'openai', accessToken: 'synthetic-token' },
        payload: {
          turn: {
            agent_id: 'synthetic', conversation_id: 'conv-1', message_id: 'msg-1',
            message_text: 'What do these say?', system_prompt: 'Read.', session_jsonl: '', consumed_inputs: [],
            provider: { api: 'openai-completions', provider: 'openai', model_id: 'synthetic', base_url: `${gateway}/v1` },
            allowed_hosts: ['127.0.0.1'],
            message_files: files.map((file) => ({ ...file, mime_type: 'application/pdf' })),
            tools: { gateway_url: gateway, definitions: [], builtin: ['bash', 'read'] },
          },
        },
      } as unknown as PollResponse,
      {},
      { heartbeatIntervalMs: 60_000, generateEmbeddings: false, timeoutMs: 30_000 } as ExecutorConfig
    );
    assert.equal(outcome.error, undefined);
    assert.equal(requests.length, 2);

    const { messages } = JSON.parse(requests[1]!) as { messages: { role: string; content: unknown }[] };
    const prompt = JSON.stringify(messages.find((message) => message.role === 'user')!.content);
    for (const expected of [
      '/workspace/input/report.pdf (application/pdf): its extracted text is in /workspace/input/report.pdf (2).txt',
      '/workspace/input/report (2).pdf (application/pdf): it has no text layer',
      '/workspace/input/damaged.pdf (application/pdf): its text could not be extracted; the PDF may be damaged',
      '/workspace/input/huge.pdf (application/pdf): its extracted text is in /workspace/input/huge.pdf.txt; only the first 1 of 2 pages fit',
    ]) assert.ok(prompt.includes(expected), `${expected}\nnot in\n${prompt}`);

    const output = JSON.stringify(messages.find((message) => message.role === 'tool')!.content);
    for (const expected of ['--- Page 1 of 2 ---', 'Revenue was 4200', '--- Page 2 of 2 ---', 'Costs were 3100', 'my own notes', '契約']) {
      assert.ok(output.includes(expected), `${expected}\nnot in\n${output}`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
