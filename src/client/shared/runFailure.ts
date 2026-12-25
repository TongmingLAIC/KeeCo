import { interfaceCopy } from './interfaceCopy';
import { modelFailureSummary } from './modelFailure';

/** RunFailureCode is the closed ledger vocabulary a native run settles with. */
const runFailureLabels: Record<string, string> = {
  task_blocked: '任务被阻止，本次未执行。',
  budget_exhausted: '本次执行已达到预算上限。',
  unknown_side_effect: '有一项操作的结果未确认，请先核对操作结果再重试。',
  model_unavailable: '执行模型当前不可用，请检查智能体的模型设置。',
  provider_truncated: '模型输出被截断，本次结果不完整。',
  internal_error: '执行时发生内部错误，请查看运行会话。',
  bridge_receipt_failed: '执行回执未能确认，请查看运行会话。',
  bridge_settled_failed: '执行结算未能确认，请查看运行会话。',
  history_unavailable: '读取会话历史失败，本次未能继续。',
  recovery_unavailable: '本次执行未能恢复，可在会话中继续。'
};

export function runFailureLabel(code: string): string | undefined {
  const label = runFailureLabels[code];
  if (label) return interfaceCopy(label);
  return modelFailureSummary(code);
}
