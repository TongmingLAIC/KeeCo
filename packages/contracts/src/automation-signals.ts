export const automationSignalSourceLabels = {
  'memory.document@1': '记忆',
  'sessions.waiting@1': '会话待处理事项',
  'sessions.goal-state@1': '会话目标进展',
  'sessions.shared-activity@1': '共享会话动态',
  'todos.due@1': '到期待办',
  'todos.feishu-changes@1': '关联飞书的待办',
  'calendar.changes@1': '日程变动',
  'highlights.decision-change@1': '决定变更',
  'items.due@1': '到期跟进事项'
} as const;

export function automationSignalSourceLabel(id: string): string {
  return Object.hasOwn(automationSignalSourceLabels, id)
    ? automationSignalSourceLabels[id as keyof typeof automationSignalSourceLabels]
    : '相关资料';
}

export interface ScheduledTaskHandoff {
  name: string;
  trigger: string;
  level?: 'remind' | 'draft';
  records?: number;
  source?: string;
  scheduledAt?: string;
  requirement?: string;
  references?: { source: string; title: string; link?: string }[];
}

export type AutomationSignalReader = (
  sql: string,
  params: string[]
) => Promise<Record<string, unknown>[]>;

export type OwnerAutomationSignal = (
  owner: { tenantId: string; userId: string; ownerId: string },
  now: Date,
  view: 'changes' | 'current'
) => Promise<readonly Record<string, unknown>[]>;

/** Who wrote a piece of content, from most to least trusted. */
export type ContentTrust = 'owner' | 'member' | 'external';

const trustOrder: readonly ContentTrust[] = ['owner', 'member', 'external'];

export function lowestTrust(levels: Iterable<ContentTrust>): ContentTrust {
  let lowest = 0;
  for (const level of levels) lowest = Math.max(lowest, trustOrder.indexOf(level));
  return trustOrder[lowest]!;
}

/** A record may only lower the trust its source declares; anything else it claims is ignored. */
export function recordTrust(source: ContentTrust, record: Record<string, unknown>): ContentTrust {
  const claimed = record['trust'];
  return claimed === 'member' || claimed === 'external' ? lowestTrust([source, claimed]) : source;
}

export interface OwnerSignalSource {
  trust: ContentTrust;
  read: OwnerAutomationSignal;
}
