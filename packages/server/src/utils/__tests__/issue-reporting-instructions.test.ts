import { describe, expect, it } from 'vitest';
import { directMcpInstructions, FIRST_RUN_INSTRUCTIONS } from '../workspace-instructions';

// Claude Code keeps only the first 4096 characters of a server's instructions.
const CLAUDE_CODE_INSTRUCTION_LIMIT = 4096;

describe('direct MCP issue reporting instructions', () => {
  const inbox = { organization: 'lobu-team', inbox: 'product.issue' };

  it.each([
    ['configured', inbox],
    ['unset', null],
  ])('fits the whole instructions inside the limit when the inbox is %s', (_, target) => {
    // A first-run session leads with FIRST_RUN_INSTRUCTIONS (mcp-handler joins
    // them with a blank line), so the composed text is the one that must fit.
    const text = `${FIRST_RUN_INSTRUCTIONS}\n\n${directMcpInstructions(target)}`;
    const reporting = text.indexOf('### Reporting Lobu issues');
    expect(text.indexOf('### Writes and approvals')).toBeLessThan(reporting);
    expect(reporting).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_INSTRUCTION_LIMIT);
  });

  it('names the configured inbox, and only discovery when there is none', () => {
    const configured = directMcpInstructions(inbox);
    expect(configured).toContain(
      'client.notifications.submit({ organization: "lobu-team", inbox: "product.issue", ... })'
    );
    expect(configured).toContain('failure_fingerprint');

    const unset = directMcpInstructions(null);
    expect(unset).not.toContain('lobu-team');
    expect(unset).toContain('notifications.listInboxes({ organization: "<recipient-workspace>" })');
  });
});
