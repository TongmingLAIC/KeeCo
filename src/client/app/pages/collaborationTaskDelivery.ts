import type { CollaborationRunView } from '@keeco/shared/api';
import { sessionMessages } from '../plugins/sessionMessages';

const PLATFORM_NOTICES = new Set([
  '执行计划数据无效，本轮已安全停止',
  '等待必要信息已超出本次执行时限，已保留当前目标与已有进度。',
  '文档版本已变化，无法继续使用这组批注选区；系统已停止重试。已有提案不会自动采纳，批注仍然保留。请在最新版重新关联后再次提交。',
  '任务尚未完成：连续三次执行未取得新进展，已保留已有结果。请调整所需能力或补充信息后继续。',
  '任务尚未完成：本轮执行已达到安全上限，已保留当前结果和进度。请继续协作或缩小剩余任务范围。',
  '任务尚未完成：主持人未能核验交付结果，已有执行记录已保留，请继续协作以补齐交付。'
]);

export function collaborationResultText(result: unknown): string {
  if (typeof result === 'string') return PLATFORM_NOTICES.has(result.trim()) ? '' : result.trim();
  if (!result || typeof result !== 'object' || Array.isArray(result)) return '';
  const value = result as Record<string, unknown>;
  if (value.presentation === 'status') return '';
  for (const key of ['answer', 'content', 'text', 'result', 'output']) {
    if (typeof value[key] === 'string' && value[key].trim()) {
      const text = value[key].trim();
      return PLATFORM_NOTICES.has(text) ? '' : text;
    }
  }
  return '';
}

export interface CollaborationTaskReply {
  content: string;
  stepId?: string;
  agentName?: string;
}

/** Render durable output without changing who produced it or the run's acceptance state. */
export function collaborationTaskReplies(run: CollaborationRunView): CollaborationTaskReply[] {
  const failedAgent = run.status === 'failed' && run.steps.some((step) => step.status === 'failed');
  const published = failedAgent ? '' : collaborationResultText(run.result);
  if (published) return [{ content: published }];
  if (
    run.presentation.lifecycle !== 'terminal' ||
    !['succeeded', 'partial', 'failed', 'cancelled'].includes(run.status)
  )
    return [];

  // Old snapshots already contain the exact settled step output. Never turn
  // streaming deltas, tool receipts or reasoning into a replacement answer.
  const deliveries =
    run.deliveries ??
    run.steps
      .filter((step) => step.status === 'succeeded')
      .map((step) => ({ stepId: step.id, agentName: step.agentName, output: step.output }));
  const seen = new Set<string>();
  return deliveries.flatMap((delivery) => {
    if (!run.steps.some((step) => step.id === delivery.stepId && step.status === 'succeeded'))
      return [];
    const content = collaborationResultText(delivery.output);
    if (!content || sessionMessages?.messageContainsAskHumanHelp(content) || seen.has(content))
      return [];
    seen.add(content);
    return [{ content, stepId: delivery.stepId, agentName: delivery.agentName }];
  });
}
