import { describe, expect, it } from 'vitest';
import { auditResourceTypeLabel, buildAuditActivitySummary } from './auditDisplay';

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

  it.each([
    ['management_session', '管理会话'],
    ['monthly_quota', '月度配额'],
    ['enterprise_creator_review', '创作审核'],
    ['gateway_api_key', 'API Key'],
    ['tenant_role', '企业角色'],
    ['identity_user', '成员'],
    ['channel_binding', '渠道绑定'],
    ['model', '模型'],
    ['team_space', '团队空间'],
    ['account', '账号'],
    ['session', '会话'],
    ['local-owner', '本机所有者'],
    ['pairing_invitation', '配对邀请'],
    ['outbound_credential', '出站凭据']
  ])('names the %s audit resource type in Chinese', (type, label) => {
    expect(auditResourceTypeLabel(type)).toBe(label);
  });
});
