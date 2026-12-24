import { describe, expect, it } from 'bun:test';
import { eventReadSql } from '../../authz/event-read-scope';

const read = {
  scope: { organizationId: 'org_test', principal: 'user_1' },
  restrictions: [],
  excludeWorkspaceAudit: false,
  excludeOperationalTrail: false,
};

describe('eventReadSql', () => {
  it('binds the org boundary and visibility after the params already in use', () => {
    const params: unknown[] = ['mine'];
    const sql = eventReadSql(read, 'f', params);

    expect(sql).toContain('f.organization_id = $2::text');
    expect(params[1]).toBe('org_test');
    const indices = new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    expect([...indices].sort((a, b) => a - b)).toEqual(params.slice(1).map((_, index) => index + 2));
    expect(sql).not.toContain('_lobu_workspace_audit');
    expect(sql).not.toContain('notification_targets');
  });

  it('adds the audit and trail exclusions only when asked', () => {
    const sql = eventReadSql(
      { ...read, excludeWorkspaceAudit: true, excludeOperationalTrail: true }, 'f', []
    );

    expect(sql).toContain(`NOT (f.metadata ? '_lobu_workspace_audit')`);
    expect(sql).toContain('notification_targets');
  });
});
