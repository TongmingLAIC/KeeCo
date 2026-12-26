import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { SessionItemView } from './types';
import { record } from './callPresentation';

export interface CollaborationTask {
  id: string;
  title: string;
  state: string;
  waits: string[];
  failure?: string;
  runId?: string;
  parentRunId?: string;
  resultValid?: boolean;
}

const taskFailureLabels: Record<string, string> = {
  order_conflict: '子任务顺序校验未通过。',
  result_schema_invalid: '结果校验未通过',
  result_expired: '子任务结果已过期。',
  remote_failed: '子任务执行失败。',
  canceled: '子任务已停止。',
  user_abandoned: '用户放弃了等待中的委托。',
  child_failed: '子任务失败。',
  hard_deadline_passed: '子任务已超过截止时间。',
  window_closed: '子任务已超出可执行时间窗口。',
  execution_unavailable: '执行服务暂不可用。',
  budget_unprepared: '子任务的预算预留未能确认。',
  authority_transferred: '会话执行权限已转移，子任务未执行。',
  authority_ceiling: '子任务权限不能超过委托者权限。',
  materials_missing: '子任务所需材料缺失。'
};

/** Delegation failures carry English diagnostics; only known codes and already
 * localized text reach the UI. */
export function taskFailureText(failure: unknown, language?: string): string | undefined {
  const fields = record(failure);
  const message = typeof fields?.message === 'string' ? fields.message : undefined;
  const code = typeof fields?.code === 'string' ? fields.code : undefined;
  if (!message && !code) return undefined;
  const label = code ? taskFailureLabels[code] : undefined;
  if (label) return interfaceCopy(label, {}, language);
  if (message && /[\u4e00-\u9fff]/.test(message)) return message;
  return interfaceCopy('子任务未能完成。', {}, language);
}

const labels: Record<string, string> = {
  pending: '等待调度',
  dispatched: '已派发',
  waiting_question: '等待答复',
  awaiting_resolution: '等待处理',
  settled: '已完成',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已停止',
  cancelled: '已停止'
};
export function collaborationActivities(items: readonly SessionItemView[], language?: string) {
  const rows = new Map<string, CollaborationTask>();
  for (const item of items) {
    const p = record(item.payload);
    if (
      item.kind !== 'call' ||
      p?.lastEventType !== 'delegation.updated' ||
      typeof p.delegationId !== 'string'
    )
      continue;
    const failure = taskFailureText(p.failure, language);
    rows.set(p.delegationId, {
      id: p.delegationId,
      title: typeof p.title === 'string' ? p.title : interfaceCopy('子任务', {}, language),
      state:
        typeof p.delegationState === 'string' ? p.delegationState : String(p.status ?? 'unknown'),
      waits: Array.isArray(p.waitFor)
        ? p.waitFor.filter((x): x is string => typeof x === 'string')
        : [],
      ...(failure ? { failure } : {}),
      ...(typeof p.childRunId === 'string' ? { runId: p.childRunId } : {}),
      ...(typeof p.parentRunId === 'string' ? { parentRunId: p.parentRunId } : {}),
      ...(typeof p.resultValid === 'boolean' ? { resultValid: p.resultValid } : {})
    });
  }
  return [...rows.values()];
}

export function taskStatus(task: CollaborationTask) {
  return interfaceCopy(
    task.resultValid === false ? '结果校验未通过' : (labels[task.state] ?? '状态未知')
  );
}
