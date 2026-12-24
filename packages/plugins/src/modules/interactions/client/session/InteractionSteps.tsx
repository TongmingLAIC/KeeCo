import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { InteractionWaitingOn } from '@keeco/shared/api/interactions';

/**
 * 交互控制权阶段的文本状态与步骤条（WP06）。
 *
 * 步骤词汇与设计 §12 一致：代理执行 → 节点确认 → 人工接管 → 交还代理。
 * 纯文本状态是精确降级（A28）——画面不可用时这些字仍是完整事实。
 */

export type InteractionPhase = 'agent' | 'confirming' | 'human' | 'resumed';

export interface InteractionStepFacts {
  mode: 'agent' | 'human';
  waitingOn: InteractionWaitingOn;
  /** takeover/stop 的节点确认：false 表示仍有未决 in-flight 操作。 */
  nodeConfirmed: boolean;
  inFlightCount: number;
  handbackConfirmed?: boolean;
}

/** 由全量事实推导当前阶段（供步骤条与状态行共用）。 */
export function interactionPhase(facts: InteractionStepFacts): InteractionPhase {
  if (facts.mode === 'human') return facts.nodeConfirmed ? 'human' : 'confirming';
  return facts.handbackConfirmed ? 'resumed' : 'agent';
}

/** 状态行文本：一个当前事实 + 未决项计数，不堆叠形容词。 */
export function interactionStatusLabel(facts: InteractionStepFacts): string {
  if (facts.mode === 'human') {
    if (!facts.nodeConfirmed) return `节点确认中（${facts.inFlightCount} 项未决）`;
    return facts.waitingOn === 'human_input' ? '人工接管中，等待输入' : '人工接管中';
  }
  if (facts.waitingOn === 'agent_step') return '代理执行中';
  if (facts.waitingOn === 'nothing') return '代理待命';
  return '代理执行中';
}

const STEPS: Array<{ key: InteractionPhase; label: string }> = [
  {
    key: 'agent',
    get label() {
      return interfaceCopy('代理执行');
    }
  },
  {
    key: 'confirming',
    get label() {
      return interfaceCopy('节点确认');
    }
  },
  {
    key: 'human',
    get label() {
      return interfaceCopy('人工接管');
    }
  },
  {
    key: 'resumed',
    get label() {
      return interfaceCopy('交还代理');
    }
  }
];

/** 步骤到达序：agent(0) → confirming → human → resumed。 */
const PHASE_ORDER: Record<InteractionPhase, number> = {
  agent: 0,
  confirming: 1,
  human: 2,
  resumed: 3
};

export function InteractionSteps({ facts }: { facts: InteractionStepFacts }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const phase = interactionPhase(facts);
  const current = PHASE_ORDER[phase];
  return (
    <ol className="ix-steps" aria-label={interfaceCopy('控制权阶段')}>
      {STEPS.map((step) => (
        <li
          key={step.key}
          aria-current={step.key === phase ? 'step' : undefined}
          data-state={
            PHASE_ORDER[step.key] === current
              ? 'current'
              : PHASE_ORDER[step.key] < current
                ? 'done'
                : 'pending'
          }
        >
          {step.label}
        </li>
      ))}
    </ol>
  );
}
