import { expect, it, vi } from 'vitest';
import { directMcpInstructions, issueReportingInstructions } from '../workspace-instructions';

it('keeps deployment-specific reporting destinations out of direct MCP sessions', () => {
  vi.stubEnv('LOBU_ISSUE_INBOX', 'example-support/example.issue');
  try {
    expect(issueReportingInstructions()).toContain('example-support');
    const direct = directMcpInstructions();
    expect(direct).not.toMatch(/example-support|example\.issue|notifications\.submit|send_feedback/);
  } finally {
    vi.unstubAllEnvs();
  }
});
