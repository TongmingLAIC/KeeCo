import type { TaskCommand } from '@keeco/automation/contracts';

const sources = [
  ['waiting', '有事在等我', 'sessions.waiting@1', true],
  ['goals', '交办的事有结果了', 'sessions.goal-state@1', true],
  ['todos', '待办快到期了', 'todos.due@1', true],
  ['calendar', '日程有变动或冲突', 'calendar.changes@1', true],
  ['decisions', '决定变更', 'highlights.decision-change@1', false],
  ['shared', '会话新动态', 'sessions.shared-activity@1', false]
] as const;

export function keeAttentionDefaults(
  owner: { id: string; agentId: string; homeSessionId: string },
  skills: readonly { name: string; instruction: string }[]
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
    ...sources.map(([key, name, source, enabled]) => ({
      ...target,
      idempotencyKey: `resident:${owner.id}:${key}`,
      name,
      prompt: '只使用本次提供的来源，引用来源链接。\n\n' + skillInstruction('attention'),
      reviewMode: 'remind' as const,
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
      idempotencyKey: `resident:${owner.id}:daily-brief`,
      name: '每日简报',
      prompt: skillInstruction('daily-brief'),
      enabled: false,
      reviewSources: ['sessions.waiting@1', 'sessions.goal-state@1', 'calendar.changes@1'],
      schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' }
    }
  ];
}
