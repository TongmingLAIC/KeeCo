import { automationRunReasonLabel } from '@keeco/contracts';
import type { AutomationRunSettled } from './dispatcher.js';

/**
 * The notification face automation needs; `NotificationService` (and its
 * managed producer) satisfies it structurally, keeping this package free of a
 * notifications dependency.
 */
export interface AutomationNotifySink {
  create(input: {
    sourceKey?: string;
    tenantId: string;
    userId: string;
    title: string;
    body: string;
    level: string;
    actionLabel: string;
    actionRoute: string;
  }): Promise<unknown>;
}

/**
 * 2026-11 automation design「完成后通知」: best-effort in-app notification to
 * the task owner once a run settles. The dispatcher swallows sink failures
 * before they can reach a run outcome, so this adapter only shapes the copy
 * and the deep link.
 */
export function automationRunNotifier(sink: AutomationNotifySink) {
  return async (settled: AutomationRunSettled) => {
    const name = settled.run.taskName ?? settled.input.name;
    // A clock-based schedule carries the zone its owner chose. A task that
    // reacts to a change has none, so it keeps the server's clock.
    const schedule = settled.input.schedule;
    const zone = schedule.kind === 'change' ? undefined : schedule.timezone;
    const when = new Date(settled.run.scheduledAt).toLocaleString('zh-CN', {
      hour12: false,
      ...(zone ? { timeZone: zone } : {})
    });
    const succeeded = settled.status === 'succeeded';
    const reason = settled.reason ? (automationRunReasonLabel(settled.reason) ?? null) : null;
    await sink.create({
      sourceKey: 'automation-run:' + settled.run.id,
      tenantId: settled.run.tenantId,
      userId: settled.run.ownerUserId,
      title: succeeded ? '自动化任务已完成' : '自动化任务执行失败',
      body: succeeded
        ? `「${name}」已于 ${when} 完成，可查看运行结果。`
        : `「${name}」于 ${when} 执行失败${reason ? `（${reason}）` : ''}，可查看运行记录处理。`,
      level: succeeded ? 'success' : 'error',
      actionLabel: '查看任务',
      actionRoute: '/automations/' + encodeURIComponent(settled.run.taskId)
    });
  };
}
