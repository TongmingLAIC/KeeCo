export interface MonitorEvent {
  seq: string;
  type: string;
  at?: string;
  runId?: string;
  kind?: string;
  status?: string;
  disposition?: string;
  note?: string;
  name?: string;
  approval?: string;
  callId?: string;
  actorId?: string;
  requests: string[];
  requestFacts?: {
    id: string;
    model: string | null;
    input: number | null;
    output: number | null;
    status: string;
  }[];
}
const names: Record<string, string> = {
  'run.started': '开始执行',
  'run.settled': '执行结束',
  'run.authorization_revoked': '运行授权已撤销',
  'input.accepted': '收到输入',
  'input.delivered': '输入已送达',
  'input.delivery_deferred': '输入延迟送达',
  'input.queued': '输入已排队',
  'input.rejected': '输入被拒绝',
  'input.source_changed': '输入来源已变更',
  'decision.recorded': '决策已记录',
  'memory.used': '使用了记忆',
  'model.routing.applied': '自动选用模型',
  'skill.notice': '技能反馈',
  'question.asked': '等待回答',
  'question.answered': '已收到回答',
  'question.follow_up_refused': '后续输入被拒绝',
  'agent.message.committed': '回复已生成',
  'agent.message.interrupted': '回复中断',
  'artifact.available': '产物已生成',
  'artifact.validation': '产物校验',
  'plan.updated': '计划更新',
  'goal.created': '目标已创建',
  'goal.updated': '目标更新',
  'goal.woken': '目标唤醒',
  'goal.stopped': '目标停止',
  'task.handoff': '任务交接',
  'delegation.updated': '委派进度',
  'delegation.approval.responded': '委派授权已回应',
  'context.compacted': '上下文已整理',
  'context.compaction': '上下文整理',
  'skill.applied': '载入技能',
  'plugin.applied': '载入插件',
  'knowledge.retrieved': '知识检索',
  'surface.published': '交互已呈现',
  'surface.action': '收到交互操作',
  'delivery.approved': '交付已获授权',
  'delivery.drafted': '准备交付',
  'delivery.receipt': '收到交付回执',
  'session.created': '会话已创建',
  'graph.sealed': '执行计划已确定',
  'history.user_message': '用户消息',
  'history.agent_message': '智能体回复',
  'session.renamed': '会话已重命名',
  'session.forked': '会话已分叉',
  'session.conversation_restored': '对话已恢复',
  'fork.created': '已创建分支',
  'branch.adopted': '已采用分支',
  'resource.linked': '关联资源',
  'resource.unlinked': '移除资源关联',
  'content.relation': '内容关联更新',
  'control.acknowledged': '控制指令已确认',
  'context.snapshot': '上下文快照',
  'delegation.created': '创建委派',
  'delegation.settled': '委派已结束',
  'delegation.dispatched': '委派已派发',
  'delegation.deferred': '委派延迟处理',
  'delegation.agent_refused': '委派被拒绝',
  'delegation.pending_stall': '委派长时间未推进',
  'delegation.reconcile_refused': '委派核对被拒绝',
  'delegation.reconcile_local_failure': '委派核对未通过',
  'process.updated': '更新执行进度',
  'plugin.lifecycle': '插件运行状态',
  'external.message.updated': '外部智能体消息',
  'external.turn.updated': '外部智能体回合',
  'knowledge.brief.published': '快报已发布',
  'plugin.delivery': '插件交付',
  'plugin.progress': '插件进度',
  'session.memory.updated': '会话记忆已更新',
  'device.access': '设备访问',
  'device.operation': '设备操作',
  'member.invited': '邀请会话成员',
  'member.removed': '移除会话成员'
};
export const states: Record<string, string> = {
  pending: '等待',
  queued: '排队中',
  running: '执行中',
  completed: '已完成',
  success: '成功',
  succeeded: '成功',
  failed: '失败',
  rejected: '已拒绝',
  interrupted: '已中断',
  cancelled: '已取消',
  canceling: '取消中',
  canceled: '已取消',
  approved: '已授权',
  denied: '已拒绝',
  recorded: '已记录',
  unknown: '结果未知',
  expired: '已过期',
  idle: '未运行',
  open: '正常',
  archived: '已归档',
  tombstoned: '已删除',
  accepted: '已接收',
  scheduled: '已排期',
  started: '处理中',
  truncated: '输出被截断',
  refused: '请求被拒绝',
  attached: '已附加',
  steer_pending: '等待送达',
  processed: '已处理',
  applied: '已应用',
  runtime_received: '运行已接收',
  intended: '待调用',
  dispatched: '已派发',
  superseded: '已替代',
  'external-unknown': '结果未知',
  resolved: '已判断',
  abstained: '未给出建议',
  active: '运行中',
  paused: '已暂停',
  complete: '已完成',
  stopped: '已停止',
  budget_exhausted: '已达到预算限制',
  draft: '草稿',
  executing: '执行中',
  partial: '部分完成',
  waiting_question: '等待答复',
  awaiting_resolution: '等待处理',
  settled: '已完成',
  pending_approval: '等待授权',
  not_accepted: '未受理',
  not_found: '未找到',
  asked: '等待回答',
  answered: '已回答',
  duplicate: '重复提交',
  conflict: '存在冲突',
  waiting: '等待中',
  resource_conflict: '资源冲突',
  max_children: '已达子任务上限',
  missing: '缺失',
  live: '进行中',
  in_progress: '进行中',
  published: '已发布',
  withdrawn: '已撤回',
  blocked: '已阻塞',
  cancel_requested: '已请求取消',
  pending_admission: '等待准入'
};
const approvalLabels: Record<string, string> = {
  pending: '等待授权',
  approved: '已授权',
  rejected: '授权已拒绝',
  cancelled: '授权已取消',
  canceled: '授权已取消',
  expired: '授权已过期'
};
const ownerTypeLabels: Record<string, string> = {
  human: '成员',
  agent: '智能体',
  service: '服务账号'
};
const reasonLabels: Record<string, string> = {
  'delegation-required': '需要权限委派',
  'operation-confirmation': '操作确认',
  'mandatory-confirmation': '必须确认'
};
const modeLabels: Record<string, string> = {
  always_ask: '每次询问',
  on_demand: '按需询问',
  on_risk: '自动审查',
  full_access: '完全访问'
};

/** Closed server codes: an unknown code must never reach the screen. */
export function eventStateLabel(value?: string | null): string | undefined {
  const key = value?.trim();
  if (!key) return undefined;
  return states[key] ?? '未知状态';
}

export function eventApprovalLabel(value?: string | null): string | undefined {
  const key = value?.trim();
  if (!key) return undefined;
  return approvalLabels[key] ?? '授权状态未知';
}

export function sessionOwnerTypeLabel(value?: string | null): string {
  const key = value?.trim();
  if (!key) return '其他类型';
  return ownerTypeLabels[key] ?? '其他类型';
}

export function approvalReasonLabel(value?: string | null): string | undefined {
  const key = value?.trim();
  if (!key) return undefined;
  return reasonLabels[key] ?? '其他授权原因';
}

export function approvalModeLabel(value?: string | null): string | undefined {
  const key = value?.trim();
  if (!key) return undefined;
  return modeLabels[key] ?? '其他授权策略';
}

export function presentMonitorEvent(e: MonitorEvent) {
  const input = e.type.startsWith('input.');
  const approval =
    e.type === 'run.authorization_revoked' || e.type === 'delivery.approved' || Boolean(e.approval);
  const additional =
    input && (e.kind === 'steer' || e.kind === 'queue' || e.type === 'input.queued');
  let title = names[e.type] ?? '其他事件';
  if (e.type === 'call.updated') title = e.kind === 'model' ? '模型请求' : '工具调用';
  if (additional && e.type === 'input.accepted')
    title = e.kind === 'steer' ? '收到追加输入' : '收到排队输入';
  const badge = e.approval
    ? eventApprovalLabel(e.approval)
    : approval
      ? '授权'
      : additional
        ? '追加输入'
        : e.type === 'question.asked'
          ? '需要回答'
          : undefined;
  return {
    title,
    badge,
    state: eventStateLabel(e.status ?? e.disposition),
    attention: approval || additional || e.type === 'question.asked'
  };
}
