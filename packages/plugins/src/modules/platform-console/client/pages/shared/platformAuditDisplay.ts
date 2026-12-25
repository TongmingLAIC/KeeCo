import {
  auditRecordTitle,
  auditResourceTypeLabel
} from '@keeco/plugins/libraries/console/client/pages/shared/auditDisplay';

const actionTitles = new Map([
  ['account.management_session.issue', '签发管理会话'],
  ['account.management_session.revoke', '撤销管理会话'],
  ['host.management_session.issue', '签发管理会话'],
  ['host.management_session.revoke', '撤销管理会话'],
  ['account.register', '注册账号'],
  ['account.personal_space.create', '创建个人空间'],
  ['enterprise_code.issue', '邀请成员'],
  ['team.member.add', '添加团队成员'],
  ['team.create', '创建团队'],
  ['identity.tenant_role.define', '更新企业角色']
]);

export function platformAuditTitle(action: string) {
  return actionTitles.get(action) ?? auditRecordTitle(action);
}

export function platformAuditObject(type: string) {
  if (type === 'management_session') return '管理会话';
  if (type === 'monthly_quota') return '月度配额';
  if (type === 'account') return '账号';
  if (type === 'tenant_role') return '企业角色';
  const label = auditResourceTypeLabel(type);
  return label === '关联对象' ? type : label;
}
