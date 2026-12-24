import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  localizedAssetField,
  type SessionCreationView,
  type SessionOptimizationView
} from '@keeco/contracts';
import { creationStateLabels } from './SessionCreationCards';
import { optimizationStateLabel } from './SessionOptimizationCards';

function creationAttention(job: SessionCreationView): string | undefined {
  if (['awaiting_confirmation', 'partial'].includes(job.state) && !job.confirmation?.accepted)
    return `confirmation:${job.confirmation?.id ?? job.state}:${job.confirmation?.digest ?? ''}`;
  if (['published', 'failed', 'cancelled'].includes(job.state)) return `finished:${job.state}`;
}

function optimizationAttention(job: SessionOptimizationView): string | undefined {
  if (job.state === 'reviewing')
    return `review:${job.review?.id ?? ''}:${job.review?.digest ?? ''}`;
  if (['adopted', 'no_improvement', 'budget_exhausted', 'failed', 'cancelled'].includes(job.state))
    return `finished:${job.state}`;
}

export function creationNotice(job: SessionCreationView, language: string) {
  if (!['agent-creator', 'skill-creator'].includes(job.command)) return;
  return {
    key: `creation:${job.id}`,
    title:
      localizedAssetField(job.artifacts.at(-1), 'name', language) ||
      interfaceCopy(job.command === 'agent-creator' ? '智能体创建' : '技能创建', {}, language),
    detail: creationStateLabels[job.state] ?? '处理中',
    attentionKey: creationAttention(job)
  };
}

export function optimizationNotice(job: SessionOptimizationView, language: string) {
  return {
    key: `optimization:${job.id}`,
    title:
      job.baseline?.name ||
      interfaceCopy(job.kind === 'agent' ? '智能体优化' : '技能优化', {}, language),
    detail: optimizationStateLabel(job.state),
    attentionKey: optimizationAttention(job)
  };
}
