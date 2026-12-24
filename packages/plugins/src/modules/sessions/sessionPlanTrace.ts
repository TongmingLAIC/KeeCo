import type { CallRecord } from '@keeco/agent-runtime';

/**
 * The plan-trace summary names each child call's status for the member-facing
 * process checkpoint. `CallStatus` includes `intended`, `dispatched` and
 * `unknown`; the latter is recorded when a call's external side effect could
 * not be confirmed, so a raw code here would read as English inside a Chinese
 * summary. Every status resolves to product copy.
 */
const SESSION_PLAN_CALL_STATUS_LABELS: Readonly<Record<CallRecord['status'], string>> = {
  intended: '待执行',
  dispatched: '执行中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
  unknown: '结果待确认'
};

export function sessionPlanCallStatusLabel(status: CallRecord['status']): string {
  return SESSION_PLAN_CALL_STATUS_LABELS[status];
}
