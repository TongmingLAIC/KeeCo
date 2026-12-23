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
    ['skill.notice', '技能反馈']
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
});
