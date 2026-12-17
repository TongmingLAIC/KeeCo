import { isKnowledgeSubscription, type SessionPluginSelection } from '@keeco/contracts';
import type { ExecutionPluginCatalogItemView } from '@keeco/shared/api/types';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { KnowledgePlanPicker, useKnowledgePlans } from './KnowledgeSubscriptionPlans';

export function knowledgeSelectionEditor(
  value: SessionPluginSelection,
  change: (next: SessionPluginSelection) => void
) {
  if (!isKnowledgeSubscription(value)) return null;
  return (
    <KnowledgePlanPicker
      value={typeof value.config?.planId === 'string' ? value.config.planId : undefined}
      onChange={(planId) => change({ ...value, config: planId ? { planId } : {} })}
    />
  );
}
export function useKnowledgeSessionOptions(
  choices: ExecutionPluginCatalogItemView[],
  selected: SessionPluginSelection[],
  browsing: boolean,
  disabled: boolean,
  add: (value: SessionPluginSelection, operations: string[], config: { planId: string }) => void
) {
  const knowledge = choices.find(
    (item) =>
      item.selection &&
      isKnowledgeSubscription(item.selection) &&
      item.selection.operations.includes('knowledge.brief')
  );
  const plans = useKnowledgePlans(browsing && !!knowledge);
  return knowledge?.selection
    ? (plans.data?.plans ?? []).map((plan) => ({
        id: 'knowledge-plan:' + plan.id,
        name: knowledge.name + ' · ' + plan.name,
        description: [plan.sources.join('、'), copy('{{v0}} 天', { v0: plan.days }), plan.focus]
          .filter(Boolean)
          .join(' · '),
        disabled,
        selected: selected.some(
          (pin) =>
            isKnowledgeSubscription(pin) &&
            pin.config?.planId === plan.id &&
            pin.operations.includes('knowledge.brief')
        ),
        onSelect: () =>
          add(
            knowledge.selection!,
            knowledge.selection!.operations.filter(
              (id) =>
                id === 'knowledge.brief' ||
                id === 'knowledge.video' ||
                id === 'knowledge.config.get' ||
                id === 'knowledge.config.save' ||
                id === 'knowledge.speech.get' ||
                id === 'knowledge.speech.save' ||
                id === 'knowledge.speech.verify' ||
                id === 'knowledge.speech.voice.remove'
            ),
            { planId: plan.id }
          )
      }))
    : [];
}
