import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SessionUpdate, ToolCallContent } from '@agentclientprotocol/sdk';
import { parseSessionEntries } from '@lobu/core';
import { DEVICE_AGENT_SPECS_BY_KIND } from '@lobu/core/contracts/worker/device-automation';
import type { PollResponse } from '@lobu/core/contracts/worker/protocol';
import { executeAutomationRun, runCli } from '../daemon/automation.js';
import { type ExecutorClient, WorkerClient } from '../daemon/client.js';
import { AcpTranscript, runAcpTurn } from '../daemon/automation-acp.js';
import { macDeviceAcpAdapters } from '../daemon/mac-device-daemon.js';

function fakeAcpAgent(dir: string, toolUpdates?: SessionUpdate[]): { script: string; trace: string } {
  const script = path.join(dir, 'fake-acp-agent.mjs');
  const trace = path.join(dir, 'trace.jsonl');
  writeFileSync(
    script,
    `import fs from 'node:fs';
import readline from 'node:readline';
const trace = process.env.FAKE_ACP_TRACE;
const waiting = new Map();
const record = (value) => fs.appendFileSync(trace, JSON.stringify(value) + '\\n');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const response = (id, result) => send({ jsonrpc: '2.0', id, result });
const update = (sessionId, value) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } });
record({ environment: {
  OPENCODE_DISABLE_PROJECT_CONFIG: process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME
} });
const input = readline.createInterface({ input: process.stdin });
// Like Claude's and Codex's adapters: a failed turn is typed only for a
// client that opted in to the AIR session-failure extension; otherwise it
// is a JSON-RPC error carrying prose.
let typedFailures = false;
for await (const line of input) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  record(message);
  if (message.method === 'initialize') {
    const air = message.params.clientCapabilities?._meta?.jetbrains?.air;
    typedFailures = air?.version >= 1 && air.capabilities?.includes('sessionFailure') === true;
    response(message.id, {
      protocolVersion: 1,
      agentCapabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: { resume: {}, close: {} }
      },
      agentInfo: { name: 'fake-codex-acp', version: '1' }
    });
  } else if (message.method === 'session/new' && process.env.FAKE_ACP_AUTH_REQUIRED === '1') {
    // ACP's spec'd auth_required error, as Codex's adapter answers a session
    // it has no provider credentials for.
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Authentication required' } });
  } else if (message.method === 'session/new') {
    response(message.id, {
      sessionId: 'acp-new-session',
      modes: { currentModeId: 'read-only', availableModes: [
        { id: 'read-only', name: 'Read-only' },
        { id: 'agent', name: 'Agent' }
      ] },
      configOptions: [
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'default', options: [{ value: 'gpt-test', name: 'GPT Test' }] },
        { id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'high', name: 'High' }] }
      ]
    });
  } else if (message.method === 'session/resume') {
    response(message.id, {
      modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] },
      configOptions: []
    });
  } else if (message.method === 'session/set_mode') {
    response(message.id, {});
  } else if (message.method === 'session/set_config_option') {
    response(message.id, { configOptions: [] });
  } else if (message.method === 'session/prompt') {
    const sessionId = message.params.sessionId;
    if (process.env.FAKE_ACP_WAIT_FOR_CANCEL === '1') {
      waiting.set(sessionId, message.id);
      continue;
    }
    if (process.env.FAKE_ACP_PROMPT_FAILURE) {
      const failure = JSON.parse(process.env.FAKE_ACP_PROMPT_FAILURE);
      if (typedFailures) {
        response(message.id, { stopReason: 'end_turn', _meta: { jetbrains: { air: { version: 1, sessionFailure: {
          id: 'turn-1:error', revision: 1, severity: 'error', ...failure
        } } } } });
      } else {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Internal error: ' + failure.title } });
      }
      continue;
    }
    update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private chain of thought' }, messageId: 'thought-1' });
    // Like the Claude ACP adapter: the call opens before its input has
    // streamed, and the arguments arrive on a later update.
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read run context', kind: 'read', status: 'pending', rawInput: {} });
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'in_progress', rawInput: { run_id: 99, title: 'Run context' } });
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: { ok: true } });
    for (const value of ${JSON.stringify(toolUpdates ?? [])}) update(sessionId, value);
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP ' }, messageId: 'answer-1' });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished' }, messageId: 'answer-1' });
    response(message.id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });
  } else if (message.method === 'session/cancel') {
    const id = waiting.get(message.params.sessionId);
    if (id !== undefined) {
      waiting.delete(message.params.sessionId);
      response(id, { stopReason: 'cancelled' });
    }
  } else if (message.method === 'session/close') {
    response(message.id, {});
  }
}
`,
    'utf8'
  );
  return { script, trace };
}

function traceLines(trace: string): Array<Record<string, unknown>> {
  return readFileSync(trace, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * Asks one permission, shaped like Codex ACP: an MCP call is announced as a
 * `tool_call` naming its server and tool, then approved under the same id.
 */
function permissionAcpAgent(
  dir: string,
  announced?: { server: string; tool: string }
): { script: string; trace: string } {
  const announcement = announced
    ? {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        title: `mcp.${announced.server}.${announced.tool}`,
        kind: 'execute',
        status: 'pending',
        rawInput: { server: announced.server, tool: announced.tool, arguments: {} },
      }
    : null;
  const script = path.join(dir, 'permission-acp-agent.mjs');
  const trace = path.join(dir, 'permission-trace.jsonl');
  writeFileSync(
    script,
    `import fs from 'node:fs';
import readline from 'node:readline';
const trace = process.env.FAKE_ACP_TRACE;
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
let promptId;
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    send({ id: message.id, result: {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } },
      agentInfo: { name: 'permission-agent', version: '1' }
    } });
  } else if (message.method === 'session/new') {
    send({ id: message.id, result: { sessionId: 'permission-session' } });
  } else if (message.method === 'session/prompt') {
    promptId = message.id;
    const announcement = ${JSON.stringify(announcement)};
    if (announcement) {
      send({ method: 'session/update', params: { sessionId: 'permission-session', update: announcement } });
    }
    send({ id: 700, method: 'session/request_permission', params: {
      sessionId: 'permission-session',
      toolCall: announcement
        ? { toolCallId: announcement.toolCallId, kind: 'execute', status: 'pending' }
        : { toolCallId: 'command-1', title: 'Run command' },
      options: [
        { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'allow_always', name: "Allow and Don't Ask Again", kind: 'allow_always' },
        { optionId: 'decline', name: 'Decline', kind: 'reject_once' }
      ]
    } });
  } else if (message.id === 700) {
    fs.writeFileSync(trace, JSON.stringify(message.result));
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  } else if (message.method === 'session/close' || message.method === 'session/set_mode') {
    send({ id: message.id, result: {} });
  }
}
`,
    'utf8'
  );
  return { script, trace };
}

describe('Automation ACP turn', () => {
  test('routes the Mac Automation through ACP and uploads its terminal transcript', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-codex-acp-automation-'));
    const { script, trace } = fakeAcpAgent(dir);
    const checkpoints: unknown[] = [];
    const snapshots: Array<{ bearer: string; status: string; jsonl: string }> = [];
    const client = {
      id: 'macos:test',
      async heartbeat(_runId: number, _progress: unknown, session: unknown) {
        if (session) checkpoints.push(session);
      },
      async completeAutomation() {
        return { ok: true, status: 'completed', run_id: 99 };
      },
      async writeAutomationTranscript(
        _runId: number,
        bearer: string,
        status: string,
        jsonl: string
      ) {
        snapshots.push({ bearer, status, jsonl });
      },
    } as unknown as ExecutorClient;
    const job: PollResponse = {
      run_id: 99,
      run_type: 'automation',
      payload: {
        automation: {
          id: '42',
          name: 'ACP Automation',
          agent_kind: 'codex',
          prompt: 'Do the work.',
        },
        event: { fired_at: new Date().toISOString(), payload: {} },
        context: {
          device: { worker_id: 'macos:test' },
          user: {},
          agent_session: {
            conversation_id: 'agent_automation_42_run_99',
            mcp_url: 'https://lobu.test/mcp/team',
            token: 'run-scoped-token',
            expires_at: Date.now() + 60_000,
          },
        },
      },
    };
    try {
      const outcome = await executeAutomationRun(client, job, {
        requireRunScopedSession: true,
        timeoutMs: 5_000,
        acpAdapters: {
          codex: {
            command: process.execPath,
            args: [script],
            env: { FAKE_ACP_TRACE: trace },
            defaultMode: 'agent',
            effortConfigId: 'reasoning_effort',
          },
        },
      });

      expect(outcome.error).toBeUndefined();
      expect(checkpoints).toEqual([
        { protocol: 'acp', agent_kind: 'codex', session_id: 'acp-new-session' },
      ]);
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]?.bearer).toBe('run-scoped-token');
      expect(snapshots[0]?.status).toBe('completed');
      expect(snapshots[0]?.jsonl).toContain('ACP finished');
      expect(readFileSync(trace, 'utf8')).toContain('session/new');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  for (const agentKind of ['claude-code', 'opencode'] as const) {
    test(`checkpoints and uploads a ${agentKind} ACP Automation`, async () => {
      const dir = mkdtempSync(path.join(tmpdir(), `lobu-${agentKind}-acp-automation-`));
      const { script, trace } = fakeAcpAgent(dir);
      const checkpoints: unknown[] = [];
      const snapshots: string[] = [];
      const client = {
        id: 'macos:test',
        async heartbeat(_runId: number, _progress: unknown, session: unknown) {
          if (session) checkpoints.push(session);
        },
        async completeAutomation() {
          return { ok: true, status: 'completed', run_id: 99 };
        },
        async writeAutomationTranscript(
          _runId: number,
          _bearer: string,
          _status: string,
          jsonl: string
        ) {
          snapshots.push(jsonl);
        },
      } as unknown as ExecutorClient;
      const job = {
        run_id: 99,
        run_type: 'automation',
        payload: {
          automation: {
            id: '42',
            agent_kind: agentKind,
            prompt: 'Do the work.',
            execution_config: {
              effort: 'high',
              ...(agentKind === 'claude-code'
                ? { max_budget_usd: 1, model: 'claude-test', permission_mode: 'acceptEdits' }
                : {}),
            },
          },
          event: { fired_at: new Date().toISOString(), payload: {} },
          context: {
            device: { worker_id: 'macos:test' },
            user: {},
            agent_session: {
              conversation_id: 'agent_automation_42_run_99',
              mcp_url: 'https://lobu.test/mcp/team',
              token: 'run-scoped-token',
              expires_at: Date.now() + 60_000,
            },
          },
        },
      } as PollResponse;
      try {
        await executeAutomationRun(client, job, {
          requireRunScopedSession: true,
          timeoutMs: 5_000,
          acpAdapters: {
            [agentKind]: {
              command: process.execPath,
              args: [script],
              env: { FAKE_ACP_TRACE: trace },
              effortConfigId: 'effort',
              ...(agentKind === 'claude-code'
                ? {
                    mcpServerName: 'lobu',
                    sessionMeta: {
                      claudeCode: { options: { settingSources: [] } },
                    },
                  }
                : {}),
            },
          },
        });

        expect(checkpoints).toEqual([
          { protocol: 'acp', agent_kind: agentKind, session_id: 'acp-new-session' },
        ]);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toContain('ACP finished');
        const calls = traceLines(trace);
        expect(calls).toContainEqual(
          expect.objectContaining({
            method: 'session/set_config_option',
            params: { sessionId: 'acp-new-session', configId: 'effort', value: 'high' },
          })
        );
        if (agentKind === 'claude-code') {
          const modelIndex = calls.findIndex(
            (call) =>
              call.method === 'session/set_config_option' &&
              (call.params as { configId?: string } | undefined)?.configId === 'model'
          );
          const modeIndex = calls.findIndex((call) => call.method === 'session/set_mode');
          expect(modelIndex).toBeGreaterThanOrEqual(0);
          expect(modelIndex).toBeLessThan(modeIndex);
          expect(calls).toContainEqual(
            expect.objectContaining({
              method: 'session/set_mode',
              params: { sessionId: 'acp-new-session', modeId: 'acceptEdits' },
            })
          );
          const created = calls.find((line) => line.method === 'session/new') as {
            params: { _meta: { claudeCode: { options: Record<string, unknown> } } };
          };
          expect(created.params._meta.claudeCode.options).toMatchObject({
            maxBudgetUsd: 1,
            settingSources: [],
          });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);
  }

  test('creates a workspace-write session with HTTP MCP, model parity, and a safe transcript', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-codex-acp-'));
    const { script, trace } = fakeAcpAgent(dir);
    const ready: string[] = [];
    try {
      const result = await runAcpTurn({
        agentKind: 'codex',
        adapter: {
          command: process.execPath,
          args: [script],
          env: { FAKE_ACP_TRACE: trace },
          defaultMode: 'agent',
          effortConfigId: 'reasoning_effort',
        },
        cwd: dir,
        prompt: 'Finish Automation 99',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        model: 'gpt-test',
        effort: 'high',
        timeoutMs: 5_000,
        onSessionReady: async (sessionId) => ready.push(sessionId),
      });

      expect(result.exitReason).toBe('ok');
      expect(result.output).toBe('ACP finished');
      expect(result.sessionId).toBe('acp-new-session');
      expect(ready).toEqual(['acp-new-session']);

      const calls = traceLines(trace);
      const created = calls.find((line) => line.method === 'session/new') as {
        params: { cwd: string; mcpServers: Array<Record<string, unknown>> };
      };
      expect(created.params.cwd).toBe(dir);
      expect(created.params.mcpServers).toEqual([
        {
          type: 'http',
          name: 'lobu-memory',
          url: 'https://lobu.test/mcp/team',
          headers: [{ name: 'Authorization', value: 'Bearer run-token' }],
        },
      ]);
      expect(calls).toContainEqual(expect.objectContaining({
        method: 'session/set_mode',
        params: { sessionId: 'acp-new-session', modeId: 'agent' },
      }));
      expect(calls).toContainEqual(expect.objectContaining({
        method: 'session/set_config_option',
        params: { sessionId: 'acp-new-session', configId: 'model', value: 'gpt-test' },
      }));
      expect(calls).toContainEqual(expect.objectContaining({
        method: 'session/set_config_option',
        params: { sessionId: 'acp-new-session', configId: 'reasoning_effort', value: 'high' },
      }));

      const parsed = parseSessionEntries(result.transcriptJsonl);
      expect(parsed.sessionId).toBe('acp-new-session');
      expect(JSON.stringify(parsed.entries)).not.toContain('private chain of thought');
      expect(JSON.stringify(parsed.entries)).toContain('Read run context');
      const toolUse = result.transcriptJsonl
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => JSON.parse(line).message?.content ?? [])
        .find((block: { type?: string }) => block.type === 'tool_use');
      expect(toolUse).toMatchObject({ name: 'Read run context', input: { run_id: 99, title: 'Run context' } });
      expect(JSON.stringify(parsed.entries)).toContain('ACP finished');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('folds late tool identity and content into the transcript through terminal updates', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-acp-tool-updates-'));
    const content: ToolCallContent[] = [{ type: 'content', content: { type: 'text', text: 'Tool output' } }];
    const { script, trace } = fakeAcpAgent(dir, [
      { sessionUpdate: 'tool_call', toolCallId: 'late-name', title: 'Preparing', status: 'pending' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'late-name', name: 'query_sdk', title: 'Read context', rawInput: { title: 'Context' }, content },
      { sessionUpdate: 'tool_call_update', toolCallId: 'late-name', name: null, title: null, content: null, status: 'failed' },
      { sessionUpdate: 'tool_call', toolCallId: 'late-title', title: 'Preparing', status: 'pending' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'late-title', title: 'Read context', rawInput: { title: 'Context' }, rawOutput: { ok: true } },
      { sessionUpdate: 'tool_call_update', toolCallId: 'late-title', status: 'completed' },
    ]);
    try {
      const result = await runAcpTurn({
        agentKind: 'codex',
        adapter: { command: process.execPath, args: [script], env: { FAKE_ACP_TRACE: trace } },
        cwd: dir,
        prompt: 'Use tools',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        timeoutMs: 5_000,
        onSessionReady: async () => {},
      });
      expect(result.exitReason).toBe('ok');
      const blocks = result.transcriptJsonl
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => JSON.parse(line).message?.content ?? []);
      expect(blocks).toContainEqual({
        type: 'tool_use', id: 'late-name', name: 'query_sdk', input: { title: 'Context' },
      });
      const failedResult = blocks.find((block) => block.tool_use_id === 'late-name');
      expect(failedResult).toMatchObject({ type: 'tool_result', is_error: true });
      expect(JSON.parse(failedResult.content[0].text)).toEqual(content);
      expect(blocks).toContainEqual({
        type: 'tool_use', id: 'late-title', name: 'Read context', input: { title: 'Context' },
      });
      expect(blocks).toContainEqual({
        type: 'tool_result', tool_use_id: 'late-title', is_error: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // An npm/bun-installed CLI is a `#!/usr/bin/env node` script, so the child
  // resolves its interpreter from the PATH it is spawned with. Discovery
  // searches the inherited PATH first and fallback dirs such as ~/.local/bin
  // second; the child's PATH must keep that order on both spawn arms.
  for (const daemon of [
    {
      // A GUI-launched daemon gets PATH=/usr/bin:/bin: without the fallback
      // dirs the child exits 127 before it starts.
      name: 'an app-launched daemon with a minimal PATH runs an env-shebang agent whose interpreter discovery found',
      inheritedInterpreter: false,
    },
    {
      // A shell-launched daemon already resolves a working interpreter; a
      // different install under a fallback dir must not displace it.
      name: 'a daemon whose PATH already resolves the interpreter keeps it ahead of the discovery fallbacks',
      inheritedInterpreter: true,
    },
  ] as const) {
    for (const arm of ['acp', 'cli'] as const) {
      test(`${arm}: ${daemon.name}`, async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'lobu-agent-path-'));
        const home = path.join(dir, 'home');
        const fallbackDir = path.join(home, '.local', 'bin');
        mkdirSync(fallbackDir, { recursive: true });
        const fallbackInterpreter = path.join(fallbackDir, 'lobu-test-interpreter');
        let inheritedPath = '/usr/bin:/bin';
        if (daemon.inheritedInterpreter) {
          writeFileSync(fallbackInterpreter, '#!/bin/sh\nexit 42\n', 'utf8');
          chmodSync(fallbackInterpreter, 0o755);
          const configuredDir = path.join(dir, 'configured-bin');
          mkdirSync(configuredDir);
          symlinkSync(process.execPath, path.join(configuredDir, 'lobu-test-interpreter'));
          inheritedPath = `${configuredDir}:${inheritedPath}`;
        } else {
          symlinkSync(process.execPath, fallbackInterpreter);
        }
        const { script, trace } = fakeAcpAgent(dir);
        const launcher = path.join(dir, 'agent');
        writeFileSync(
          launcher,
          `#!/usr/bin/env lobu-test-interpreter\n${
            arm === 'acp' ? `import ${JSON.stringify(script)};` : "console.log('CLI finished');"
          }\n`,
          'utf8'
        );
        chmodSync(launcher, 0o755);
        const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
        process.env.HOME = home;
        process.env.PATH = inheritedPath;
        try {
          const result =
            arm === 'acp'
              ? await runAcpTurn({
                  agentKind: 'codex',
                  adapter: { command: launcher, env: { FAKE_ACP_TRACE: trace } },
                  cwd: dir,
                  prompt: 'Finish Automation 99',
                  mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
                  timeoutMs: 5_000,
                  onSessionReady: async () => {},
                })
              : await runCli(
                  DEVICE_AGENT_SPECS_BY_KIND.get('pi')!,
                  'Finish Automation 99',
                  undefined,
                  { wiring: undefined, env: {} },
                  5_000,
                  launcher
                );

          expect(result.error).toBeNull();
          expect(result.exitReason).toBe('ok');
          expect(result.output.trim()).toBe(arm === 'acp' ? 'ACP finished' : 'CLI finished');
        } finally {
          process.env.HOME = saved.HOME;
          process.env.PATH = saved.PATH;
          rmSync(dir, { recursive: true, force: true });
        }
      }, 15_000);
    }
  }

  for (const adapter of [
    { name: 'exits', body: 'exit 127', exitReason: 'crash', error: 'status=127' },
    { name: 'never answers', body: 'exec sleep 30', exitReason: 'timeout', error: 'timed out' },
  ] as const) {
    test(`an adapter that ${adapter.name} before initialize ends the turn within its deadline`, async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'lobu-acp-setup-bound-'));
      const launcher = path.join(dir, 'agent');
      writeFileSync(launcher, `#!/bin/sh\n${adapter.body}\n`, 'utf8');
      chmodSync(launcher, 0o755);
      try {
        const result = await runAcpTurn({
          agentKind: 'codex',
          adapter: { command: launcher },
          cwd: dir,
          prompt: 'Finish Automation 99',
          mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
          timeoutMs: 1_000,
          onSessionReady: async () => {},
        });

        expect(result.exitReason).toBe(adapter.exitReason);
        expect(result.error).toContain(adapter.error);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);
  }

  test('isolates OpenCode project/global settings while preserving its explicit adapter env', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-opencode-acp-isolation-'));
    const { script, trace } = fakeAcpAgent(dir);
    try {
      const result = await runAcpTurn({
        agentKind: 'opencode',
        adapter: {
          command: process.execPath,
          args: [script],
          env: {
            FAKE_ACP_TRACE: trace,
            OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          },
          effortConfigId: 'effort',
          isolateXdgConfig: true,
          mcpServerName: 'lobu',
        },
        cwd: dir,
        prompt: 'Finish Automation 99',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        timeoutMs: 5_000,
        onSessionReady: async () => {},
      });

      expect(result.exitReason).toBe('ok');
      const environment = traceLines(trace)[0] as {
        environment: {
          OPENCODE_DISABLE_PROJECT_CONFIG?: string;
          XDG_CONFIG_HOME?: string;
        };
      };
      expect(environment.environment.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
      expect(environment.environment.XDG_CONFIG_HOME).toContain('lobu-acp-config-');
      expect(existsSync(environment.environment.XDG_CONFIG_HOME!)).toBe(false);
      const created = traceLines(trace).find((line) => line.method === 'session/new') as {
        params: { mcpServers: Array<Record<string, unknown>> };
      };
      expect(created.params.mcpServers[0]?.name).toBe('lobu');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // The Mac daemon's real adapter table, launched against the fake agent.
  const macAdapters = macDeviceAcpAdapters({
    codex: '/opt/test/codex',
    claude: '/opt/test/claude',
    openCode: '/opt/test/opencode',
  });
  for (const policy of [
    { agentKind: 'opencode', asks: 'a command', optionId: 'allow_always' },
    { agentKind: 'claude-code', asks: 'a command', optionId: 'decline' },
    { agentKind: 'codex', asks: 'a command', optionId: 'decline' },
    {
      agentKind: 'codex',
      asks: 'a Lobu tool',
      announced: { server: 'lobu-memory', tool: 'run_sdk' },
      optionId: 'allow_once',
    },
    {
      agentKind: 'codex',
      asks: 'an unlisted Lobu tool',
      announced: { server: 'lobu-memory', tool: 'save_memory' },
      optionId: 'decline',
    },
    {
      agentKind: 'codex',
      asks: 'a listed tool on another MCP server',
      announced: { server: 'github', tool: 'run_sdk' },
      optionId: 'decline',
    },
  ] as const) {
    test(`${policy.agentKind} answers ${policy.optionId} when asked for ${policy.asks}`, async () => {
      const dir = mkdtempSync(path.join(tmpdir(), `lobu-${policy.agentKind}-permission-`));
      const { script, trace } = permissionAcpAgent(
        dir,
        'announced' in policy ? policy.announced : undefined
      );
      const adapter = macAdapters[policy.agentKind];
      if (!adapter) throw new Error(`no ${policy.agentKind} adapter`);
      try {
        const result = await runAcpTurn({
          agentKind: policy.agentKind,
          adapter: {
            ...adapter,
            command: process.execPath,
            args: [script],
            env: { FAKE_ACP_TRACE: trace },
          },
          cwd: dir,
          prompt: 'Use a tool',
          mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
          timeoutMs: 5_000,
          onSessionReady: async () => {},
        });

        expect(result.exitReason).toBe('ok');
        expect(JSON.parse(readFileSync(trace, 'utf8'))).toEqual({
          outcome: { outcome: 'selected', optionId: policy.optionId },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);
  }

  test('resumes the exact persisted session without listing local sessions', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-codex-acp-resume-'));
    const { script, trace } = fakeAcpAgent(dir);
    try {
      const result = await runAcpTurn({
        agentKind: 'codex',
        adapter: {
          command: process.execPath,
          args: [script],
          env: { FAKE_ACP_TRACE: trace },
          defaultMode: 'agent',
          effortConfigId: 'reasoning_effort',
        },
        cwd: dir,
        prompt: 'Continue the run',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        resumeSessionId: 'persisted-session-99',
        timeoutMs: 5_000,
        onSessionReady: async () => {},
      });

      expect(result.sessionId).toBe('persisted-session-99');
      const calls = traceLines(trace);
      expect(calls.some((line) => line.method === 'session/new')).toBe(false);
      expect(calls.some((line) => line.method === 'session/list')).toBe(false);
      expect(calls).toContainEqual(expect.objectContaining({
        method: 'session/resume',
        params: expect.objectContaining({ sessionId: 'persisted-session-99' }),
      }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('cancels the ACP prompt and tears down the adapter tree on shutdown', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-codex-acp-cancel-'));
    const { script, trace } = fakeAcpAgent(dir);
    const controller = new AbortController();
    try {
      const running = runAcpTurn({
        agentKind: 'codex',
        adapter: {
          command: process.execPath,
          args: [script],
          env: { FAKE_ACP_TRACE: trace, FAKE_ACP_WAIT_FOR_CANCEL: '1' },
          defaultMode: 'agent',
          effortConfigId: 'reasoning_effort',
        },
        cwd: dir,
        prompt: 'Wait until cancelled',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        timeoutMs: 10_000,
        abortSignal: controller.signal,
        onSessionReady: async () => {},
      });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (existsSync(trace) && readFileSync(trace, 'utf8').includes('session/prompt')) break;
        await Bun.sleep(20);
      }
      controller.abort();
      const result = await running;

      expect(result.exitReason).toBe('cancelled');
      expect(traceLines(trace).some((line) => line.method === 'session/cancel')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('classifies an ACP deadline separately from daemon cancellation', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-codex-acp-timeout-'));
    const { script, trace } = fakeAcpAgent(dir);
    try {
      const result = await runAcpTurn({
        agentKind: 'codex',
        adapter: {
          command: process.execPath,
          args: [script],
          env: { FAKE_ACP_TRACE: trace, FAKE_ACP_WAIT_FOR_CANCEL: '1' },
          defaultMode: 'agent',
          effortConfigId: 'reasoning_effort',
        },
        cwd: dir,
        prompt: 'Wait until the deadline',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        // The same budget also bounds setup, so leave room for the adapter to spawn.
        timeoutMs: 2_000,
        onSessionReady: async () => {},
      });

      expect(result.exitReason).toBe('timeout');
      expect(result.error).toContain('timed out');
      expect(traceLines(trace).some((line) => line.method === 'session/cancel')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test.each([
    ['a usage limit', { category: 'limit', actions: [] }, 'PROVIDER_QUOTA_EXHAUSTED'],
    ['a rate limit', { category: 'limit', actions: ['retry'] }, 'PROVIDER_QUOTA_EXHAUSTED'],
    ['a sign-in wall', { category: 'access', actions: ['login'] }, 'PROVIDER_AUTH'],
    ['a full context window', { category: 'limit', actions: ['new_session'] }, undefined],
    ['a provider error', { category: 'service', actions: ['retry'] }, undefined],
  ])('reports %s from the adapter typed failure, not its prose', async (_name, failure, errorCode) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-acp-typed-failure-'));
    const { script, trace } = fakeAcpAgent(dir);
    const title = "You've hit your session limit · resets 6:30am (Europe/London)";
    const reports: Array<Record<string, unknown>> = [];
    const client = {
      id: 'macos:test',
      async heartbeat() {},
      async completeAutomation(_runId: number, body: Record<string, unknown>) {
        reports.push(body);
        return { ok: true, status: 'failed', run_id: 99 };
      },
      async writeAutomationTranscript() {},
    } as unknown as ExecutorClient;
    const job: PollResponse = {
      run_id: 99,
      run_type: 'automation',
      payload: {
        automation: { id: '42', name: 'ACP Automation', agent_kind: 'claude-code', prompt: 'Do the work.' },
        event: { fired_at: new Date().toISOString(), payload: {} },
        context: {
          device: { worker_id: 'macos:test' },
          user: {},
          agent_session: {
            conversation_id: 'agent_automation_42_run_99',
            mcp_url: 'https://lobu.test/mcp/team',
            token: 'run-scoped-token',
            expires_at: Date.now() + 60_000,
          },
        },
      },
    };
    try {
      await executeAutomationRun(client, job, {
        requireRunScopedSession: true,
        timeoutMs: 5_000,
        acpAdapters: {
          'claude-code': {
            command: process.execPath,
            args: [script],
            env: { FAKE_ACP_TRACE: trace, FAKE_ACP_PROMPT_FAILURE: JSON.stringify({ ...failure, title }) },
          },
        },
      });

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ error: title, exit_reason: 'error_message' });
      expect(reports[0]?.error_code).toBe(errorCode);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('a completed turn carrying a recovered-retry warning still completes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-acp-recovered-warning-'));
    const { script, trace } = fakeAcpAgent(dir);
    try {
      const result = await runAcpTurn({
        agentKind: 'codex',
        adapter: {
          command: process.execPath,
          args: [script],
          env: {
            FAKE_ACP_TRACE: trace,
            // Codex keeps the warning of a retry it recovered from on the
            // completed turn's response.
            FAKE_ACP_PROMPT_FAILURE: JSON.stringify({
              category: 'limit',
              severity: 'warning',
              title: 'Reconnecting... 1/5',
              actions: [],
            }),
          },
        },
        cwd: dir,
        prompt: 'Do the work.',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        timeoutMs: 5_000,
        onSessionReady: async () => {},
      });

      expect(result.exitReason).toBe('ok');
      expect(result.error).toBeNull();
      expect(result.errorCode).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('reports an adapter that cannot sign in to its provider as a provider auth failure', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-acp-auth-required-'));
    const { script, trace } = fakeAcpAgent(dir);
    try {
      const result = await runAcpTurn({
        agentKind: 'codex',
        adapter: {
          command: process.execPath,
          args: [script],
          env: { FAKE_ACP_TRACE: trace, FAKE_ACP_AUTH_REQUIRED: '1' },
        },
        cwd: dir,
        prompt: 'Do the work.',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        timeoutMs: 5_000,
        onSessionReady: async () => {},
      });

      expect(result.exitReason).toBe('crash');
      expect(result.error).toContain('Authentication required');
      expect(result.errorCode).toBe('PROVIDER_AUTH');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('each finalize round uploads a byte-exact prefix extension', async () => {
    const transcript = new AcpTranscript('/workspace');
    transcript.setSession('acp-multi-round');
    transcript.appendTurn('first prompt', [
      { kind: 'assistant', messageId: 'm1', text: 'round one' },
    ]);
    const firstUpload = transcript.toJsonl();
    // The server's snapshot upsert only accepts a continuation that extends the
    // stored bytes exactly, so the frozen session header must not drift.
    await Bun.sleep(1_100);
    transcript.appendTurn('finalize nudge', [
      { kind: 'assistant', messageId: 'm2', text: 'round two' },
    ]);
    const secondUpload = transcript.toJsonl();

    expect(secondUpload.startsWith(firstUpload)).toBe(true);
    expect(secondUpload).toContain('round two');
  });

  test('a rejected resume surfaces the adapter error, not a serialization throw', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lobu-codex-acp-resume-fail-'));
    const script = path.join(dir, 'rejecting-agent.mjs');
    writeFileSync(
      script,
      `import readline from 'node:readline';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
      agentInfo: { name: 'rejecting-agent', version: '1' }
    } });
  } else if (message.method === 'session/resume') {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'no such session' } });
  }
}
`,
      'utf8'
    );
    try {
      const result = await runAcpTurn({
        agentKind: 'codex',
        adapter: {
          command: process.execPath,
          args: [script],
          defaultMode: 'agent',
          effortConfigId: 'reasoning_effort',
        },
        cwd: dir,
        prompt: 'Continue a session the agent lost',
        mcp: { url: 'https://lobu.test/mcp/team', bearer: 'run-token' },
        resumeSessionId: 'session-the-agent-forgot',
        timeoutMs: 5_000,
        onSessionReady: async () => {},
      });

      expect(result.exitReason).toBe('crash');
      expect(result.error).toContain('no such session');
      expect(result.transcriptJsonl).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('WorkerClient uploads with the run token, never the device PAT', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        authorization: headers.get('authorization'),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json({ id: 1 });
    }) as typeof fetch;
    try {
      const client = new WorkerClient({
        apiUrl: 'https://lobu.test/',
        workerId: 'macos:test',
        authToken: 'device-pat-must-not-cross',
        capabilities: { 'automations.execute': true },
      });
      await client.writeAutomationTranscript(
        99,
        'run-scoped-token',
        'completed',
        '{"type":"session","id":"acp"}\n'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(requests).toEqual([
      {
        url: 'https://lobu.test/lobu/worker/transcript/snapshot',
        authorization: 'Bearer run-scoped-token',
        body: {
          runId: 99,
          terminalStatus: 'completed',
          snapshotJsonl: '{"type":"session","id":"acp"}\n',
        },
      },
    ]);
  });
});
