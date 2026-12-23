import { describe, expect, it } from 'vitest';
import {
  auditRecordTitle,
  auditResourceTypeLabel,
  buildAuditActivitySummary
} from './auditDisplay';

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

  it.each([
    ['account.register', '注册账号'],
    ['account.closed', '注销账号'],
    ['account.password.change', '修改账号密码'],
    ['account.feishu.bind', '绑定飞书账号'],
    ['account.claim.proof', '账号归属证明'],
    ['account.merge.propose', '发起账号合并'],
    ['account.connection.activate', '激活账号连接'],
    ['account.pairing.create', '创建设备配对邀请'],
    ['account.device.endpoint', '更新设备端点'],
    ['account.device.authorize', '授权设备'],
    ['account.outbound_credential.record', '记录出站凭据'],
    ['account.personal_space.create', '创建个人空间'],
    ['account.context.leave', '退出企业'],
    ['account.closure.leave', '注销账号并退出企业'],
    ['account.management_session.revoke', '撤销管理会话'],
    ['host.management_session.issue', '签发管理会话'],
    ['host.owner.initialize', '初始化本机所有者'],
    ['personal_space.purged', '个人空间已清理'],
    ['authority.ceiling.refused', '授权裁定被拒绝'],
    ['peer.grant.approve', '批准对端授权'],
    ['peer.session.request', '对端会话请求'],
    ['enterprise_code.issue', '生成成员邀请'],
    ['team.create', '创建团队'],
    ['team_space.create', '创建团队空间'],
    ['creator_review.submit', '提交创作审核'],
    ['quota.action', '处理配额超限'],
    ['quota.usage.reset', '重置配额用量'],
    ['monthly_quota.reconciliation.retry', '重试月度用量对账'],
    ['model.routing.update', '修改模型路由'],
    ['model.video.create', '创建视频任务'],
    ['gateway.tenant_api_key.copy', '复制 API Key'],
    ['gateway.tenant_api_key.rotation_link_rejected', 'API Key 轮换关联被拒绝'],
    ['identity.tenant_role.assign', '分配企业角色'],
    ['identity.channel_binding.bind', '绑定外部渠道账号']
  ])('names the %s audit action instead of returning its raw code', (action, title) => {
    expect(auditRecordTitle(action)).toBe(title);
  });

  it.each([
    ['authority', '授权范围'],
    ['peer_device', '对端设备'],
    ['peer_pairing', '对端配对'],
    ['peer_invitation', '对端邀请'],
    ['peer_grant', '对端授权'],
    ['account_connection', '账号连接'],
    ['account_merge_plan', '账号合并计划']
  ])('names the %s audit resource type in Chinese', (type, label) => {
    expect(auditResourceTypeLabel(type)).toBe(label);
  });
});
