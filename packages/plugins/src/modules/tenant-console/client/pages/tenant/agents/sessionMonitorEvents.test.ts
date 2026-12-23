import { describe, expect, it } from 'vitest';
import { presentMonitorEvent, type MonitorEvent } from './sessionMonitorEvents';

const event = (type: string): MonitorEvent => ({ seq: '1', type, requests: [] });

describe('presentMonitorEvent', () => {
  it.each([
    ['delegation.created', '创建委派'],
    ['delegation.settled', '委派已结束'],
    ['delegation.dispatched', '委派已派发'],
    ['delegation.deferred', '委派延迟处理'],
    ['delegation.agent_refused', '委派被拒绝'],
    ['session.renamed', '会话已重命名'],
    ['session.forked', '会话已分叉'],
    ['session.conversation_restored', '对话已恢复'],
    ['fork.created', '已创建分支'],
    ['branch.adopted', '已采用分支'],
    ['resource.linked', '关联资源'],
    ['resource.unlinked', '移除资源关联'],
    ['content.relation', '内容关联更新'],
    ['control.acknowledged', '控制指令已确认'],
    ['context.snapshot', '上下文快照'],
    ['input.source_changed', '输入来源已变更'],
    ['decision.recorded', '决策已记录'],
    ['memory.used', '使用了记忆'],
    // The run projection writes this when a task's sealed model route is
    // applied; the monitor timeline must name it, not print the ledger code.
    ['model.routing.applied', '自动选用模型'],
    // Skill-admin feedback lands in the session log as this fact.
    ['skill.notice', '技能反馈'],
    // Events appended to the session log by other writers (delegation stall,
    // brief publication, plugin host, session memory) must be named too.
    ['delegation.pending_stall', '委派长时间未推进'],
    ['delegation.reconcile_refused', '委派核对被拒绝'],
    ['delegation.reconcile_local_failure', '委派核对未通过'],
    ['process.updated', '更新执行进度'],
    ['plugin.lifecycle', '插件运行状态'],
    ['external.message.updated', '外部智能体消息'],
    ['external.turn.updated', '外部智能体回合'],
    ['knowledge.brief.published', '快报已发布'],
    ['plugin.delivery', '插件交付'],
    ['plugin.progress', '插件进度'],
    ['session.memory.updated', '会话记忆已更新'],
    // Session membership changes are appended to the same session log.
    ['member.invited', '邀请会话成员'],
    ['member.removed', '移除会话成员']
  ])('names the %s event in Chinese instead of its raw type', (type, label) => {
    expect(presentMonitorEvent(event(type)).title).toBe(label);
  });

  it.each([
    ['scheduled', '已排期'],
    ['queued', '排队中'],
    ['steer_pending', '等待送达'],
    ['attached', '已附加']
  ])('names the %s input disposition in Chinese instead of its raw code', (disposition, label) => {
    expect(
      presentMonitorEvent({ seq: '1', type: 'input.accepted', disposition, requests: [] }).state
    ).toBe(label);
  });

  it.each([
    ['intended', '待调用'],
    ['dispatched', '已派发'],
    ['superseded', '已替代'],
    ['external-unknown', '结果未知'],
    ['resolved', '已判断'],
    ['abstained', '未给出建议'],
    ['active', '运行中'],
    ['paused', '已暂停'],
    ['complete', '已完成'],
    ['stopped', '已停止'],
    ['budget_exhausted', '已达到预算限制'],
    ['draft', '草稿'],
    ['executing', '执行中'],
    ['partial', '部分完成'],
    ['waiting_question', '等待答复'],
    ['awaiting_resolution', '等待处理'],
    ['settled', '已完成']
  ])('names the %s status in Chinese instead of its raw code', (status, label) => {
    expect(
      presentMonitorEvent({ seq: '1', type: 'call.updated', status, requests: [] }).state
    ).toBe(label);
  });
});
