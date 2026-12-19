import { expect, it, vi } from 'vitest';
import { buildWorkspaceInstructions, issueReportingInstructions } from '../workspace-instructions';

it('keeps deployment-specific reporting destinations out of direct MCP sessions', async () => {
  vi.stubEnv('LOBU_ISSUE_INBOX', 'example-support/example.issue');
  try {
    expect(issueReportingInstructions()).toContain('example-support');
    const direct = await buildWorkspaceInstructions('example-workspace', { audience: 'direct-mcp' });
    expect(direct).not.toMatch(/example-support|example\.issue|notifications\.submit|send_feedback/);
  } finally {
    vi.unstubAllEnvs();
  }
});
