import { type AuditEntry } from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';

export type AuditActivityTone = 'blue' | 'green' | 'purple' | 'orange' | 'red' | 'teal';

export interface AuditActivitySummary {
  action: string;
  actor: string;
  detail: string;
  domain: string;
  tagColor: string;
  time: string;
  timeValue: string;
  title: string;
  tone: AuditActivityTone;
}

export function auditDetailText(entry: AuditEntry) {
  if (entry.detail) {
    return entry.detail;
  }
  return auditPayloadText(entry.payload);
}

export function buildAuditActivitySummary(entry: AuditEntry): AuditActivitySummary {
  const copy = auditActionCopy(entry.action);
  const subject = auditSubject(entry);
  const context = auditContext(entry);
  return {
    ...copy,
    action: entry.action,
    actor: entry.actorEmail || entry.actorId || '系统',
    detail: [subject, context].filter(Boolean).join(' · ') || '点击查看完整审计详情',
    time: formatFullDateTime(entry.createdAt),
    timeValue: entry.createdAt
  };
}

export function translateKnownOperationalText(value: string): string {
  const text = value.trim();
  if (!text) return '';
  if (/^unknown resource profile/i.test(text)) return '资源规格不存在';
  if (/^tenant instance cap reached/i.test(text)) return '租户实例总量已达上限';
  if (/^running capacity reached/i.test(text)) return '运行实例容量已达上限';
  if (/^no online compute nodes available/i.test(text)) return '暂无在线计算节点';
  if (/^resource profile .+ requires .+ CPU units/i.test(text)) return '资源规格超过集群 CPU 容量';
  if (/^resource profile .+ requires .+ MB memory/i.test(text)) return '资源规格超过集群内存容量';
  if (/^cluster CPU waterline reached/i.test(text)) return '集群 CPU 水位已达上限';
  if (/^cluster memory waterline reached/i.test(text)) return '集群内存水位已达上限';
  return text;
}

export function auditPayloadSummary(payload?: Record<string, unknown>) {
  if (!payload || Object.keys(payload).length === 0) {
    return '—';
  }
  return Object.entries(payload)
    .slice(0, 3)
    .map(([key, value]) => `${key}: ${shortValue(value)}`)
    .join(', ');
}

function auditPayloadText(payload?: Record<string, unknown>) {
  if (!payload || Object.keys(payload).length === 0) {
    return '—';
  }
  return JSON.stringify(payload, null, 2);
}

function shortValue(value: unknown) {
  if (value === null || value === undefined) {
    return '—';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

function auditActionCopy(
  action: string
): Omit<AuditActivitySummary, 'action' | 'actor' | 'detail' | 'time' | 'timeValue'> {
  const exact: Record<
    string,
    Omit<AuditActivitySummary, 'action' | 'actor' | 'detail' | 'time' | 'timeValue'>
  > = {
    'billing.priceVersion.create': {
      title: '创建计费价格版本（已废弃）',
      domain: '成本计量',
      tagColor: 'gold',
      tone: 'orange'
    },
    'billing.providerBill.import': {
      title: '导入供应商账单',
      domain: '成本计量',
      tagColor: 'gold',
      tone: 'orange'
    },
    'gateway.apiKey.create': {
      title: '创建 API Key',
      domain: 'API 网关',
      tagColor: 'blue',
      tone: 'blue'
    },
    'gateway.apiKey.delete': {
      title: '删除 API Key',
      domain: 'API 网关',
      tagColor: 'red',
      tone: 'red'
    },
    'gateway.apiKey.revoke': {
      title: '吊销 API Key',
      domain: 'API 网关',
      tagColor: 'red',
      tone: 'red'
    },
    'gateway.apiKey.rotate': {
      title: '轮换 API Key',
      domain: 'API 网关',
      tagColor: 'orange',
      tone: 'orange'
    },
    'identity.member.create': {
      title: '新增成员',
      domain: '成员访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'identity.member.archive': {
      title: '归档成员',
      domain: '成员访问',
      tagColor: 'red',
      tone: 'red'
    },
    'identity.member.import': {
      title: '导入成员',
      domain: '成员访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'identity.member.login_failures.clear': {
      title: '清除登录失败次数',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'identity.member.password.reset': {
      title: '重置成员密码',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'identity.roles.replace': {
      title: '替换成员角色',
      domain: '成员访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'account.device.credential.rotate': {
      title: '轮换设备凭据',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'enterprise.profile.updated': {
      title: '更新企业资料',
      domain: '企业',
      tagColor: 'blue',
      tone: 'blue'
    },
    'identity.service_accounts.create': {
      title: '创建服务账号',
      domain: 'API 网关',
      tagColor: 'blue',
      tone: 'blue'
    },
    'identity.service_accounts.update': {
      title: '更新服务账号',
      domain: 'API 网关',
      tagColor: 'purple',
      tone: 'purple'
    },
    'identity.member.roles.update': {
      title: '更新成员角色',
      domain: '成员访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'identity.member.suspend': {
      title: '停用成员',
      domain: '成员访问',
      tagColor: 'orange',
      tone: 'orange'
    },
    'identity.serviceAccount.create': {
      title: '创建服务账号',
      domain: 'API 网关',
      tagColor: 'blue',
      tone: 'blue'
    },
    'identity.serviceAccount.update': {
      title: '更新服务账号',
      domain: 'API 网关',
      tagColor: 'purple',
      tone: 'purple'
    },
    'identity.sso.certificate.rotate': {
      title: '轮换 SSO 证书',
      domain: '企业认证',
      tagColor: 'orange',
      tone: 'orange'
    },
    'identity.sso.disable': {
      title: '停用 SSO',
      domain: '企业认证',
      tagColor: 'red',
      tone: 'red'
    },
    'identity.sso.syncDryRun': {
      title: '执行 SSO 同步预检',
      domain: '企业认证',
      tagColor: 'cyan',
      tone: 'teal'
    },
    'identity.sso.test': {
      title: '测试 SSO 配置',
      domain: '企业认证',
      tagColor: 'cyan',
      tone: 'teal'
    },
    'identity.sso.update': {
      title: '更新 SSO 配置',
      domain: '企业认证',
      tagColor: 'purple',
      tone: 'purple'
    },
    'identity.team.create': {
      title: '创建团队',
      domain: '组织访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'identity.team.members.move': {
      title: '移动团队成员',
      domain: '组织访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'identity.team.update': {
      title: '更新团队',
      domain: '组织访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'observability.alert.action': {
      title: '记录告警处置',
      domain: '风险告警',
      tagColor: 'orange',
      tone: 'orange'
    },
    'observability.notificationChannel.upsert': {
      title: '更新通知渠道',
      domain: '风险告警',
      tagColor: 'cyan',
      tone: 'teal'
    },
    'quota.action.record': {
      title: '记录配额处理',
      domain: '配额预算',
      tagColor: 'purple',
      tone: 'purple'
    },
    'quota.policy.upsert': {
      title: '更新配额策略',
      domain: '配额预算',
      tagColor: 'purple',
      tone: 'purple'
    },
    'enterprise.created': { title: '企业已创建', domain: '企业', tagColor: 'blue', tone: 'blue' },
    'enterprise.updated': {
      title: '企业信息已更新',
      domain: '企业',
      tagColor: 'blue',
      tone: 'blue'
    },
    'enterprise.suspended': {
      title: '企业已冻结',
      domain: '企业',
      tagColor: 'orange',
      tone: 'orange'
    },
    'quota.tenant.update': {
      title: '配额已调整',
      domain: '配额预算',
      tagColor: 'gold',
      tone: 'orange'
    },
    'resource.admission.accepted': {
      title: '资源准入通过',
      domain: '运行资源',
      tagColor: 'green',
      tone: 'green'
    },
    'resource.admission.queued': {
      title: '资源准入排队',
      domain: '运行资源',
      tagColor: 'orange',
      tone: 'orange'
    },
    'resource.admission.rejected': {
      title: '资源准入拒绝',
      domain: '运行资源',
      tagColor: 'red',
      tone: 'red'
    },
    'usage.export.create': {
      title: '创建用量导出',
      domain: '用量计量',
      tagColor: 'blue',
      tone: 'blue'
    },
    'usage.recalculate': {
      title: '重算用量数据',
      domain: '用量计量',
      tagColor: 'gold',
      tone: 'orange'
    },
    'account.register': {
      title: '注册账号',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.closed': {
      title: '注销账号',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'account.password.change': {
      title: '修改账号密码',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.password.setup': {
      title: '设置账号密码',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.password.operator_reset': {
      title: '操作员重置账号密码',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'account.feishu.bind': {
      title: '绑定飞书账号',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.feishu.unlink': {
      title: '解绑飞书账号',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.feishu.login': {
      title: '飞书账号登录',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.feishu.register': {
      title: '飞书账号注册',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.claim.proof': {
      title: '账号归属证明',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.claim.import': {
      title: '导入账号归属',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.claim.default_repair': {
      title: '修复默认账号归属',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.merge.propose': {
      title: '发起账号合并',
      domain: '账号安全',
      tagColor: 'purple',
      tone: 'purple'
    },
    'account.merge.complete': {
      title: '完成账号合并',
      domain: '账号安全',
      tagColor: 'purple',
      tone: 'purple'
    },
    'account.connection.begin': {
      title: '开始账号连接',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.connection.activate': {
      title: '激活账号连接',
      domain: '账号安全',
      tagColor: 'green',
      tone: 'green'
    },
    'account.connection.suspend': {
      title: '暂停账号连接',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.connection.revoke': {
      title: '撤销账号连接',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'account.pairing.create': {
      title: '创建设备配对邀请',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.pairing.consume': {
      title: '使用设备配对邀请',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.device.endpoint': {
      title: '更新设备端点',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.device.authorize': {
      title: '授权设备',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.device.self_revoke': {
      title: '自行撤销设备',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'account.device.revoke_legacy': {
      title: '撤销旧版设备',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'account.device.cancel_handoff': {
      title: '取消设备交接',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.device.primary': {
      title: '设为主设备',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.device.block': {
      title: '停用设备',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.device.allow': {
      title: '允许设备',
      domain: '账号安全',
      tagColor: 'green',
      tone: 'green'
    },
    'account.outbound_credential.record': {
      title: '记录出站凭据',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.outbound_credential.rotate': {
      title: '轮换出站凭据',
      domain: '账号安全',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.outbound_credential.forget': {
      title: '清除出站凭据',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'account.outbound_credential.seal': {
      title: '封存出站凭据',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.outbound_credential.reseal': {
      title: '重新封存出站凭据',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.personal_space.create': {
      title: '创建个人空间',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'account.context.leave': {
      title: '退出企业',
      domain: '组织访问',
      tagColor: 'orange',
      tone: 'orange'
    },
    'account.closure.leave': {
      title: '注销账号并退出企业',
      domain: '组织访问',
      tagColor: 'red',
      tone: 'red'
    },
    'account.management_session.revoke': {
      title: '撤销管理会话',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'host.management_session.issue': {
      title: '签发管理会话',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'host.management_session.revoke': {
      title: '撤销管理会话',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'host.owner.initialize': {
      title: '初始化本机所有者',
      domain: '账号安全',
      tagColor: 'blue',
      tone: 'blue'
    },
    'personal_space.purged': {
      title: '个人空间已清理',
      domain: '账号安全',
      tagColor: 'red',
      tone: 'red'
    },
    'authority.ceiling.resolved': {
      title: '确定授权范围',
      domain: '授权治理',
      tagColor: 'purple',
      tone: 'purple'
    },
    'authority.ceiling.refused': {
      title: '授权裁定被拒绝',
      domain: '授权治理',
      tagColor: 'red',
      tone: 'red'
    },
    'peer.device.create': {
      title: '创建设备',
      domain: '设备协作',
      tagColor: 'blue',
      tone: 'blue'
    },
    'peer.invitation.create': {
      title: '创建对端邀请',
      domain: '设备协作',
      tagColor: 'blue',
      tone: 'blue'
    },
    'peer.pair.request': {
      title: '发起对端配对',
      domain: '设备协作',
      tagColor: 'blue',
      tone: 'blue'
    },
    'peer.pair.transition': {
      title: '更新对端配对状态',
      domain: '设备协作',
      tagColor: 'purple',
      tone: 'purple'
    },
    'peer.grant.approve': {
      title: '批准对端授权',
      domain: '设备协作',
      tagColor: 'green',
      tone: 'green'
    },
    'peer.grant.revoke': {
      title: '撤销对端授权',
      domain: '设备协作',
      tagColor: 'red',
      tone: 'red'
    },
    'peer.session.request': {
      title: '对端会话请求',
      domain: '设备协作',
      tagColor: 'purple',
      tone: 'purple'
    },
    'peer.session.authorize_owner': {
      title: '授权所有者会话',
      domain: '设备协作',
      tagColor: 'purple',
      tone: 'purple'
    },
    'peer.resource.access': {
      title: '访问对端资源',
      domain: '设备协作',
      tagColor: 'blue',
      tone: 'blue'
    },
    'peer.certificate.renew': {
      title: '续期对端证书',
      domain: '设备协作',
      tagColor: 'orange',
      tone: 'orange'
    },
    'peer.connection.observe': {
      title: '观察对端连接',
      domain: '设备协作',
      tagColor: 'blue',
      tone: 'blue'
    },
    'peer.network.configure': {
      title: '配置对端网络',
      domain: '设备协作',
      tagColor: 'purple',
      tone: 'purple'
    },
    'peer.webrtc.configure': {
      title: '配置对端 WebRTC',
      domain: '设备协作',
      tagColor: 'purple',
      tone: 'purple'
    },
    'peer.relay.configure': {
      title: '配置对端中继',
      domain: '设备协作',
      tagColor: 'purple',
      tone: 'purple'
    },
    'enterprise_code.issue': {
      title: '生成成员邀请',
      domain: '组织访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'enterprise_code.revoke': {
      title: '撤销成员邀请',
      domain: '组织访问',
      tagColor: 'red',
      tone: 'red'
    },
    'enterprise_code.redeem': {
      title: '使用邀请加入企业',
      domain: '组织访问',
      tagColor: 'green',
      tone: 'green'
    },
    'team.create': {
      title: '创建团队',
      domain: '组织访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'team.update': {
      title: '修改团队',
      domain: '组织访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'team.delete': {
      title: '删除团队',
      domain: '组织访问',
      tagColor: 'red',
      tone: 'red'
    },
    'team.member.add': {
      title: '添加团队成员',
      domain: '组织访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'team.member.remove': {
      title: '移出团队成员',
      domain: '组织访问',
      tagColor: 'orange',
      tone: 'orange'
    },
    'team.member.primary': {
      title: '设置主团队',
      domain: '组织访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'team_space.create': {
      title: '创建团队空间',
      domain: '组织访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'team_space.invite': {
      title: '邀请团队成员',
      domain: '组织访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'team_space.invitation.revoke': {
      title: '撤销团队邀请',
      domain: '组织访问',
      tagColor: 'red',
      tone: 'red'
    },
    'team_space.join': {
      title: '加入团队空间',
      domain: '组织访问',
      tagColor: 'green',
      tone: 'green'
    },
    'team_space.member.role': {
      title: '修改团队成员角色',
      domain: '组织访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'team_space.member.remove': {
      title: '移出团队空间成员',
      domain: '组织访问',
      tagColor: 'orange',
      tone: 'orange'
    },
    'creator_review.submit': {
      title: '提交创作审核',
      domain: '创作审核',
      tagColor: 'blue',
      tone: 'blue'
    },
    'creator_review.approve': {
      title: '通过创作审核',
      domain: '创作审核',
      tagColor: 'green',
      tone: 'green'
    },
    'creator_review.return': {
      title: '退回创作审核',
      domain: '创作审核',
      tagColor: 'orange',
      tone: 'orange'
    },
    'creator_review.publish': {
      title: '发布创作审核',
      domain: '创作审核',
      tagColor: 'green',
      tone: 'green'
    },
    'creator_review.approve-code': {
      title: '批准代码创作审核',
      domain: '创作审核',
      tagColor: 'green',
      tone: 'green'
    },
    'creator_review.withdraw': {
      title: '撤回创作审核',
      domain: '创作审核',
      tagColor: 'orange',
      tone: 'orange'
    },
    'quota.action': {
      title: '处理配额超限',
      domain: '配额预算',
      tagColor: 'orange',
      tone: 'orange'
    },
    'quota.usage.reset': {
      title: '重置配额用量',
      domain: '配额预算',
      tagColor: 'orange',
      tone: 'orange'
    },
    'monthly_quota.reconciliation.retry': {
      title: '重试月度用量对账',
      domain: '配额预算',
      tagColor: 'orange',
      tone: 'orange'
    },
    'model.routing.update': {
      title: '修改模型路由',
      domain: '模型网关',
      tagColor: 'purple',
      tone: 'purple'
    },
    'model.video.create': {
      title: '创建视频任务',
      domain: '模型网关',
      tagColor: 'blue',
      tone: 'blue'
    },
    'model.video.transition': {
      title: '更新视频任务进度',
      domain: '模型网关',
      tagColor: 'purple',
      tone: 'purple'
    },
    'model.video.cancel': {
      title: '取消视频任务',
      domain: '模型网关',
      tagColor: 'orange',
      tone: 'orange'
    },
    'gateway.tenant_api_key.create': {
      title: '创建 API Key',
      domain: 'API 网关',
      tagColor: 'blue',
      tone: 'blue'
    },
    'gateway.tenant_api_key.revoke': {
      title: '吊销 API Key',
      domain: 'API 网关',
      tagColor: 'red',
      tone: 'red'
    },
    'gateway.tenant_api_key.rotate': {
      title: '轮换 API Key',
      domain: 'API 网关',
      tagColor: 'orange',
      tone: 'orange'
    },
    'gateway.tenant_api_key.copy': {
      title: '复制 API Key',
      domain: 'API 网关',
      tagColor: 'blue',
      tone: 'blue'
    },
    'gateway.personal_api_key.copy': {
      title: '复制个人 API Key',
      domain: 'API 网关',
      tagColor: 'blue',
      tone: 'blue'
    },
    'gateway.tenant_api_key.rotation_link_rejected': {
      title: 'API Key 轮换关联被拒绝',
      domain: 'API 网关',
      tagColor: 'red',
      tone: 'red'
    },
    'identity.tenant_role.define': {
      title: '更新企业角色',
      domain: '成员访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'identity.tenant_role.assign': {
      title: '分配企业角色',
      domain: '成员访问',
      tagColor: 'purple',
      tone: 'purple'
    },
    'identity.channel_binding.bind': {
      title: '绑定外部渠道账号',
      domain: '成员访问',
      tagColor: 'blue',
      tone: 'blue'
    },
    'identity.channel_binding.fail': {
      title: '外部渠道绑定失败',
      domain: '成员访问',
      tagColor: 'orange',
      tone: 'orange'
    }
  };
  const matched = exact[action];
  if (matched) return matched;
  if (action.startsWith('resource.admission.')) {
    return { title: '记录资源准入', domain: '运行资源', tagColor: 'cyan', tone: 'teal' };
  }
  if (action.startsWith('gateway.')) {
    return { title: '记录 API 网关变更', domain: 'API 网关', tagColor: 'blue', tone: 'blue' };
  }
  if (action.startsWith('identity.')) {
    return { title: '记录身份治理变更', domain: '组织访问', tagColor: 'purple', tone: 'purple' };
  }
  if (action.startsWith('quota.')) {
    return { title: '记录配额变更', domain: '配额预算', tagColor: 'gold', tone: 'orange' };
  }
  if (action.startsWith('observability.')) {
    return { title: '记录运维告警变更', domain: '风险告警', tagColor: 'orange', tone: 'orange' };
  }
  if (action.startsWith('usage.') || action.startsWith('billing.')) {
    return { title: '记录用量计量变更', domain: '用量计量', tagColor: 'blue', tone: 'blue' };
  }
  return { title: '记录系统操作', domain: '审计', tagColor: 'default', tone: 'blue' };
}

const genericAuditTitles = new Set([
  '记录资源准入',
  '记录 API 网关变更',
  '记录身份治理变更',
  '记录配额变更',
  '记录运维告警变更',
  '记录用量计量变更',
  '记录系统操作'
]);

/** Known action name, or the complete action code when no exact name exists. */
export function auditRecordTitle(action: string) {
  const title = auditActionCopy(action).title;
  return genericAuditTitles.has(title) ? action : title;
}

function auditSubject(entry: AuditEntry) {
  const resourceType = auditResourceTypeLabel(entry.resourceType);
  const resourceName =
    payloadString(entry.payload, 'name') ||
    payloadString(entry.payload, 'display_name') ||
    payloadString(entry.payload, 'email') ||
    payloadString(entry.payload, 'token_preview') ||
    payloadString(entry.payload, 'provider') ||
    shortResourceId(entry.resourceId);
  if (resourceType && resourceName) return `${resourceType} ${resourceName}`;
  return resourceType || resourceName || '';
}

function auditContext(entry: AuditEntry) {
  const payload = entry.payload;
  if (entry.action.startsWith('resource.admission.')) {
    const profile = payloadString(payload, 'resource_profile');
    const reason = payloadString(payload, 'reason');
    return [
      profile ? `资源规格 ${profile}` : '',
      reason ? `原因：${translateKnownOperationalText(reason)}` : ''
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (entry.action === 'identity.member.import') {
    const imported = payloadNumber(payload, 'imported');
    const invalid = payloadNumber(payload, 'invalid');
    if (imported !== undefined || invalid !== undefined) {
      return `导入 ${imported ?? 0} 位，异常 ${invalid ?? 0} 位`;
    }
  }
  if (entry.action === 'identity.team.members.move') {
    const count = payloadNumber(payload, 'member_count');
    return count === undefined ? '' : `移动 ${count} 位成员`;
  }
  if (entry.action === 'identity.sso.syncDryRun') {
    const created = payloadNumber(payload, 'create');
    const updated = payloadNumber(payload, 'update');
    const disabled = payloadNumber(payload, 'disable');
    return `新增 ${created ?? 0} · 更新 ${updated ?? 0} · 停用 ${disabled ?? 0}`;
  }
  if (entry.action === 'gateway.apiKey.rotate') {
    const reason = payloadString(payload, 'reason');
    return reason ? `轮换原因：${reason}` : '';
  }
  if (entry.action === 'observability.alert.action') {
    return auditTransitionLabel(
      payloadString(payload, 'transition') || payloadString(payload, 'action')
    );
  }
  const status = payloadString(payload, 'status');
  const reason = payloadString(payload, 'reason');
  return auditStatusLabel(status) || (reason ? translateKnownOperationalText(reason) : '');
}

export function auditResourceTypeLabel(type: string | undefined) {
  if (!type) return '';
  const labels: Record<string, string> = {
    agentInstance: '运行实例',
    enterpriseAuthProvider: '企业认证',
    enterprise_code: '企业邀请码',
    gatewayApiKey: 'API Key',
    modelPriceVersion: '价格版本（已废弃）',
    observabilityAlert: '告警',
    observabilityNotificationChannel: '通知渠道',
    providerBill: '供应商账单',
    quotaAction: '配额处理',
    quotaPolicy: '配额策略',
    serviceAccount: '服务账号',
    team: '团队',
    tenant: '企业',
    service_account: '服务账号',
    login_device: '设备',
    tenantQuota: '企业配额',
    usageExportJob: '用量导出任务',
    usageRecalculationJob: '用量重算任务',
    user: '成员',
    management_session: '管理会话',
    monthly_quota: '月度配额',
    enterprise_creator_review: '创作审核',
    gateway_api_key: 'API Key',
    tenant_role: '企业角色',
    identity_user: '成员',
    channel_binding: '渠道绑定',
    model: '模型',
    team_space: '团队空间',
    account: '账号',
    session: '会话',
    'local-owner': '本机所有者',
    pairing_invitation: '配对邀请',
    outbound_credential: '出站凭据',
    model_video: '视频任务',
    authority: '授权范围',
    peer_device: '对端设备',
    peer_pairing: '对端配对',
    peer_invitation: '对端邀请',
    peer_grant: '对端授权',
    account_connection: '账号连接',
    account_merge_plan: '账号合并计划',
    'memory-console': '记忆库控制台'
  };
  return labels[type] ?? '关联对象';
}

function payloadString(payload: Record<string, unknown> | undefined, key: string) {
  const value = payload?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function payloadNumber(payload: Record<string, unknown> | undefined, key: string) {
  const value = payload?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function auditTransitionLabel(value: string) {
  const labels: Record<string, string> = {
    acknowledge: '标记处理中',
    assigned: '分派风险',
    batchReviewed: '批量复核通过',
    close: '关闭风险',
    closed: '关闭风险',
    note: '记录备注',
    processing: '标记处理中',
    reviewed: '复核通过'
  };
  return labels[value] ?? '';
}

function auditStatusLabel(value: string) {
  const labels: Record<string, string> = {
    active: '状态：启用',
    disabled: '状态：停用',
    failed: '状态：失败',
    healthy: '状态：正常',
    pending: '状态：等待中',
    revoked: '状态：已吊销',
    running: '状态：运行中',
    suspended: '状态：停用'
  };
  return labels[value] ?? '';
}

function shortResourceId(value: string | undefined) {
  if (!value) return '';
  return value.length > 12 ? `${value.slice(0, 8)}...` : value;
}
