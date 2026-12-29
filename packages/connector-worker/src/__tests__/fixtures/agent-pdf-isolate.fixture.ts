import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { PollResponse } from '@lobu/core/contracts/worker/protocol';
import { withPdfText } from '../../agent-turn/pdf-text.js';
import { executeAgentTurnRun } from '../../daemon/agent-turn.js';
import type { ExecutorClient } from '../../daemon/client.js';
import type { ExecutorConfig } from '../../daemon/executor.js';
import { IsolateExecutor } from '../../executor/isolate.js';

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

const line = (text: string, size = 12) => `BT /F1 ${size} Tf 72 720 Td (${text}) Tj ET`;
const hugePage = `${line('x'.repeat(90))}\n`.repeat(36_000);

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
    { name: 'huge.pdf', data: pdf(line('Summary'), hugePage) },
    // A blank first page is not a sign of a scan when the rest did not fit.
    { name: 'cover.pdf', data: pdf('', hugePage) },
    // Some exporters put a byte-order mark before the header.
    { name: 'marked.pdf', data: Buffer.concat([Buffer.from('\ufeff'), Buffer.from(pdf(line('Marked page')), 'base64')]).toString('base64') },
    // One line, longer than the `read` tool shows, in type small enough to fit the page.
    { name: 'long.pdf', data: pdf(line(`${'word '.repeat(12_600)}LAST`, 0.01)) },
  ];
  const command = "cd /workspace/input && ls && tail -n +1 'report.pdf (2).txt' report.pdf.txt japanese.pdf.txt marked.pdf.txt";
  const calls = [
    { name: 'bash', arguments: JSON.stringify({ command }) },
    { name: 'read', arguments: JSON.stringify({ file_path: '/workspace/input/long.pdf.txt', offset: 5 }) },
  ];
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(Buffer.concat(chunks).toString());
    const choice = requests.length === 1
      ? { index: 0, delta: { role: 'assistant', tool_calls: calls.map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: call })) }, finish_reason: 'tool_calls' }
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
            message_files: files.map((file) => ({ ...file, mime_type: file.name.endsWith('.txt') ? 'text/plain' : 'application/pdf' })),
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
      '/workspace/input/cover.pdf (application/pdf): its text was not extracted, because it is over the limit',
    ]) assert.ok(prompt.includes(expected), `${expected}\nnot in\n${prompt}`);

    const output = JSON.stringify(messages.filter((message) => message.role === 'tool').map((message) => message.content));
    for (const expected of ['--- Page 1 of 2 ---', 'Revenue was 4200', '--- Page 2 of 2 ---', 'Costs were 3100', 'my own notes', '契約', 'Marked page', 'word LAST']) {
      assert.ok(output.includes(expected), `${expected}\nnot in\n${output}`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a turn cancelled while its PDFs are being read gets no text', async () => {
  const file = { name: 'report.pdf', mimeType: 'application/pdf', data: pdf(line('Revenue was 4200')) };
  const cancel = new AbortController();
  const read = withPdfText([file], cancel.signal);
  cancel.abort();
  assert.deepEqual(await read, [file]);
});

test('a sync extracts the text of files within its limits, and a refused one does not end the run', async () => {
  const dense = pdf(...Array.from({ length: 6 }, () => line('word '.repeat(12_000), 0.01)));
  const code = `module.exports.default = class {
    execute() {}
    async sync(ctx) {
      const bytes = (name) => new Uint8Array(Buffer.from(ctx.config[name], 'base64'));
      const read = (data, options) => ctx.extractText(data, { mimeType: 'application/pdf', ...options }).catch((error) => error.message);
      const results = await Promise.all([
        read(bytes('report')),
        read(bytes('damaged')),
        read(new Uint8Array(10 * 1024 * 1024 + 1)),
        read(bytes('dense'), { maxBytes: 100000 }),
        read(bytes('dense'), { maxBytes: 50 * 1024 * 1024 }),
        read(ctx.config.report),
        read(bytes('scan')),
        read(bytes('dense'), { maxBytes: 100 }),
        read(bytes('report'), { mimeType: 'text/rtf' }),
        ctx.extractText(bytes('report')).catch((error) => error.message),
      ]);
      return { status: 'complete', metadata: { results } };
    }
  };`;
  const result = await new IsolateExecutor({ timeoutMs: 60_000 }).execute(code, {
    mode: 'sync', feedKey: 'files', checkpoint: null, entityIds: [], credentials: null, sessionState: null, env: {},
    config: {
      report: pdf(line('Revenue was 4200'), line('Costs were 3100')),
      damaged: Buffer.from('%PDF-1.4\nnothing else').toString('base64'),
      dense,
      scan: pdf(''),
    },
  });
  const results = (result as { metadata: { results: unknown[] } }).metadata.results;
  const [report, damaged, tooLarge, small, large, notBytes, scan, noRoom, otherType, noType] = results as [
    ...{ text: string; truncated: boolean }[]
  ];
  assert.equal(report!.truncated, false);
  assert.ok(report!.text.includes('Costs were 3100'));
  assert.equal(damaged, 'the PDF is damaged or password-protected');
  assert.equal(tooLarge, 'the file is over the 10485760-byte limit');
  // Pages hold about 60 KB each, and only whole pages are returned.
  assert.equal(small!.truncated, true);
  assert.equal(small!.text.split('--- Page ').length - 1, 1);
  assert.equal(large!.truncated, true);
  assert.equal(large!.text.split('--- Page ').length - 1, 4);
  assert.ok(Buffer.byteLength(large!.text) <= 256 * 1024);
  assert.equal(notBytes, 'ctx.extractText(data, options): data must be a Uint8Array');
  assert.deepEqual(scan, { text: '', truncated: false });
  assert.deepEqual(noRoom, { text: '', truncated: true });
  assert.equal(otherType, 'ctx.extractText cannot read text/rtf');
  assert.equal(noType, 'ctx.extractText cannot read a file without a mimeType');
});

test('files waiting to be read stay in the connector heap, not in the shared worker', async () => {
  const size = 8 * 1024 * 1024;
  const code = `module.exports.default = class {
    execute() {}
    async sync(ctx) {
      // Padding ahead of the final pointer leaves every offset in the file valid.
      const report = Buffer.from(ctx.config.report, 'base64');
      const end = report.lastIndexOf('startxref');
      const data = new Uint8Array(${size}).fill(32);
      data.set(report.subarray(0, end));
      data.set(report.subarray(end), ${size} - (report.length - end));
      const attempt = (read) => read.then((pdf) => pdf.text.includes('Revenue was 4200'), (error) => error.message);
      const queued = await Promise.all(Array.from({ length: 16 }, () => attempt(ctx.extractText(data, { mimeType: 'application/pdf' }))));
      // Straight to the host, around the queue.
      const direct = await Promise.all([1, 2].map(() => attempt(__lobuHost.async('extractText', data, 'application/pdf'))));
      return { status: 'complete', metadata: { queued, direct } };
    }
  };`;
  const before = process.memoryUsage().arrayBuffers;
  let peak = 0;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().arrayBuffers - before); }, 2);
  const result = await new IsolateExecutor({ timeoutMs: 60_000, memoryMb: 32 }).execute(code, {
    mode: 'sync', feedKey: 'files', checkpoint: null, entityIds: [], credentials: null, sessionState: null, env: {},
    config: { report: pdf(line('Revenue was 4200')) },
  }).finally(() => clearInterval(sampler));
  const { queued, direct } = (result as { metadata: { queued: unknown[]; direct: unknown[] } }).metadata;
  assert.deepEqual(queued, Array.from({ length: 16 }, () => true));
  assert.ok(peak < 6 * size, `the worker held ${peak} bytes`);
  assert.deepEqual(direct, [true, 'another file is still being read']);
});
