import type { TaskCommand } from '@keeco/automation/contracts';
import { keeAttentionPrompt } from './skills/attention/index.js';

const sources = [
  ['waiting', '有事在等我', 'sessions.waiting@1', true],
  ['goals', '交办的事有结果了', 'sessions.goal-state@1', true],
  ['decisions', '决定变更', 'highlights.decision-change@1', false],
  ['shared', '会话新动态', 'sessions.shared-activity@1', false]
] as const;

/** Offered only where the host keeps an item ledger. */
const itemsSource = ['items', '跟进的事到时间了', 'items.due@1', true] as const;
const itemsReview = {
  reviewTools: ['items.read', 'items.remind', 'items.reschedule'],
  budget: { maxCalls: 12, maxAttemptsPerCall: 1, runDeadlineMs: 120_000 }
};

const taskKey = (residentId: string, key: string) => `resident:${residentId}:${key}`;

/** Their sources are gone: the operating system reminds about its own reminders and events. */
export const keeRetiredAttention = (residentId: string) =>
  ['todos', 'feishu-todos', 'calendar'].map((key) => taskKey(residentId, key));

export function keeAttentionDefaults(
  owner: { id: string; agentId: string; homeSessionId: string },
  skills: readonly { name: string; instruction: string }[],
  host: { items?: boolean } = {}
): TaskCommand[] {
  function skillInstruction(name: string) {
    const instruction = skills.find((skill) => skill.name === name)?.instruction.trim();
    if (!instruction) throw new Error('Missing bundled skill ' + name);
    return instruction;
  }
  const target = {
    agentId: owner.agentId,
    targetSessionId: owner.homeSessionId,
    deliveryPolicy: 'owner_review',
    permission: 'request_approval',
    notifyOnCompletion: true,
    budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 120_000 }
  } as const;
  return [
    ...[...sources, ...(host.items ? [itemsSource] : [])].map(([key, name, source, enabled]) => ({
      ...target,
      idempotencyKey: taskKey(owner.id, key),
      name,
      prompt: keeAttentionPrompt(skillInstruction('attention'), key === 'items'),
      reviewMode: 'remind' as const,
      ...(key === 'items' ? itemsReview : {}),
      enabled,
      schedule: {
        kind: 'change' as const,
        source,
        resource: 'owner',
        coalesceMs: 90_000,
        timezone: 'UTC'
      }
    })),
    {
      ...target,
      idempotencyKey: taskKey(owner.id, 'daily-brief'),
      name: '每日简报',
      prompt: skillInstruction('daily-brief'),
      enabled: false,
      reviewSources: ['sessions.waiting@1', 'sessions.goal-state@1'],
      schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' }
    }
  ];
}
