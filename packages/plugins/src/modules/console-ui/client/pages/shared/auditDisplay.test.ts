import { describe, expect, it } from 'vitest';
import { buildAuditActivitySummary } from './auditDisplay';

function auditEntry(action: string) {
  return {
    id: 'audit-1',
    action,
    actorEmail: 'admin@example.com',
    resourceType: 'user',
    resourceId: 'user-1',
    payload: { email: 'member@example.com' },
    createdAt: '2026-07-16T08:00:00Z'
  };
}

describe('auditDisplay', () => {
  it.each([
    ['identity.member.password.reset', '重置成员密码', '账号安全'],
    ['identity.member.login_failures.clear', '清除登录失败次数', '账号安全']
  ])('presents %s as an explicit security action', (action, title, domain) => {
    expect(buildAuditActivitySummary(auditEntry(action))).toMatchObject({ title, domain });
  });
});
