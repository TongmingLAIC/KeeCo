import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { SessionGoalView } from '../session/types';

type AttentionText = Partial<
  Record<import('@keeco/contracts').SessionGoalAttention['reason'], string>
>;
const calendar = optionalContribution<{ calendarGoalAttention: AttentionText }>(
  'session.goalAttention',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.goalAttention.ts',
    { eager: true, import: 'default' }
  )
);

export const goalStatusLabels: Record<SessionGoalView['status'], string> = {
  active: '运行中',
  paused: '已暂停',
  complete: '已完成',
  stopped: '已停止',
  budget_exhausted: '已达到预算限制'
};

const attentionText: AttentionText = {
  ...calendar?.calendarGoalAttention,
  model_unavailable:
    '所选模型当前不可用或授权已变化。请检查模型连接与授权，再重试。需要更换模型时，请在输入框选择后创建新目标。',
  project_unavailable: '项目目录当前不可访问。请检查目录连接与访问授权，再重试。',
  resources_unavailable: '目标所用的附件或资料当前不可访问。请检查资料版本与访问授权，再重试。',
  capability_unavailable:
    '所选技能、插件、连接或智能体当前不可用。请检查安装状态、版本与授权，再重试。',
  authorization_required: '目标的执行授权已变化。请检查账号与资源授权，再重试。',
  execution_unavailable:
    '本次推进未获准执行，目标已暂停。请检查模型、能力与项目设置后重试；本次没有占用续行次数。',
  awaiting_answer: '目标在等待你的回答。回答后会自动继续，也可以直接点“继续”。',
  no_progress: '连续两轮没有取得进展，目标已暂停。补充信息或调整目标后再继续。',
  needs_user: '目标缺少继续所需的条件，已暂停。补充条件后会自动继续，也可以直接点“继续”。',
  plan_review: '助手先为这个目标制定了方案。审阅并执行方案后，目标会自动继续；也可以直接点“继续”。'
};
export function goalAttentionText(
  attention: import('@keeco/contracts').SessionGoalAttention | null | undefined
): string | undefined {
  if (attention?.kind === 'execution_failed')
    return '本次执行失败，目标已暂停。查看会话中的失败原因后可重试。';
  if (attention?.kind === 'blocked') return attentionText[attention.reason];
  if (attention?.kind !== 'admission_refused') return undefined;
  return attentionText[attention.reason] ?? attentionText.execution_unavailable;
}
