export type CollaborationHistoryGroupMode = 'time' | 'participation';

export interface CollaborationHistoryGroup<T> {
  id: string;
  label: string;
  items: T[];
}

export interface CollaborationHistoryParticipationSection<T> {
  id: 'initiated' | 'participated';
  label: string;
  groups: CollaborationHistoryGroup<T>[];
}

type HistoryItem = {
  id: string;
  updatedAt?: string;
  createdAt?: string;
  createdByUserId?: string;
  participation?: 'initiated' | 'participated';
};

function startOfLocalDay(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate());
}

function parseTimestamp(value?: string): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function collaborationTimeGroupLabel(
  timestamp: string | undefined,
  now = new Date()
): string {
  return labelForTimestamp(parseTimestamp(timestamp), now);
}

function labelForTimestamp(millis: number | undefined, now: Date): string {
  if (millis === undefined) return '更早';
  const then = new Date(millis);
  const today = startOfLocalDay(now);
  const day = startOfLocalDay(then);
  const deltaDays = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  if (deltaDays <= 0) return '今天';
  if (deltaDays === 1) return '昨天';
  if (deltaDays < 7) return `${deltaDays}天前`;
  return `${then.getFullYear()}年${then.getMonth() + 1}月`;
}

export function groupCollaborationsByTime<T extends HistoryItem>(
  items: T[],
  now = new Date()
): CollaborationHistoryGroup<T>[] {
  const groups: CollaborationHistoryGroup<T>[] = [];
  const indexByLabel = new Map<string, number>();
  for (const item of items) {
    const timestamp = parseTimestamp(item.updatedAt) ?? parseTimestamp(item.createdAt);
    const label = labelForTimestamp(timestamp, now);
    const existing = indexByLabel.get(label);
    if (existing === undefined) {
      indexByLabel.set(label, groups.length);
      groups.push({ id: label, label, items: [item] });
      continue;
    }
    groups[existing].items.push(item);
  }
  return groups;
}

export function collaborationParticipation(
  item: Pick<HistoryItem, 'participation' | 'createdByUserId'>,
  currentUserId?: string
): 'initiated' | 'participated' {
  if (item.participation === 'initiated' || item.participation === 'participated') {
    return item.participation;
  }
  if (currentUserId && item.createdByUserId === currentUserId) return 'initiated';
  return 'participated';
}

export function groupCollaborationsByParticipation<T extends HistoryItem>(
  items: T[],
  currentUserId?: string,
  now = new Date()
): CollaborationHistoryParticipationSection<T>[] {
  const initiated: T[] = [];
  const participated: T[] = [];
  for (const item of items) {
    if (collaborationParticipation(item, currentUserId) === 'initiated') initiated.push(item);
    else participated.push(item);
  }
  return [
    {
      id: 'initiated' as const,
      label: '我发起的',
      groups: groupCollaborationsByTime(initiated, now)
    },
    {
      id: 'participated' as const,
      label: '我参与的',
      groups: groupCollaborationsByTime(participated, now)
    }
  ].filter((section) => section.groups.length > 0);
}
