import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type { HistoryEntry } from '@keeco/shared/pluginUI/sessionHistory';
import type { ComponentProps } from 'react';
import type { NativeAgentBadge } from '@keeco/components/advanced/NativeAgentBadge';
import type { LucideIcon } from 'lucide-react';

export type { SessionHistoryFields, HistoryEntry } from '@keeco/shared/pluginUI/sessionHistory';

interface HistoryPresentation {
  id: string;
  title(): string;
  Icon: LucideIcon;
  OutlineIcon?: LucideIcon;
  describe(entry: HistoryEntry):
    | {
        grouped: boolean;
        badge?: ComponentProps<typeof NativeAgentBadge>['fallback'];
        groupId?: string | undefined;
        groupName?: string | undefined;
        timestamp?: string | undefined;
        timeLabel: string;
      }
    | undefined;
}

const history = discoverContributions<HistoryPresentation>(
  'session.history',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.history.ts',
    { eager: true, import: 'default' }
  )
);

const presenters = [
  ...uniqueEntries(
    'session.history',
    history.map((plugin) => [plugin.id, plugin] as const)
  ).values()
];

export function sessionHistory(entry: HistoryEntry) {
  for (const presenter of presenters) {
    const details = presenter.describe(entry);
    if (details) return details;
  }
}

export function historySections<T extends HistoryEntry & { id: string }>(
  entries: T[],
  title: (entry: T) => string
) {
  return presenters.flatMap((presenter) => {
    const groups = new Map<string, { name: string; entries: T[] }>();
    const times = new Map<T, string>();
    for (const entry of entries) {
      const details = presenter.describe(entry);
      if (!details?.grouped) continue;
      times.set(entry, details.timestamp ?? '');
      const key = details.groupId ?? entry.id;
      const group = groups.get(key);
      if (group) group.entries.push(entry);
      else groups.set(key, { name: details.groupName ?? title(entry), entries: [entry] });
    }
    if (!groups.size) return [];
    const timestamp = (entry: T) => times.get(entry) ?? '';
    for (const group of groups.values())
      group.entries.sort((a, b) => timestamp(b).localeCompare(timestamp(a)));
    return [{ ...presenter, groups }];
  });
}
