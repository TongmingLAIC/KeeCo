import { CalendarClock } from 'lucide-react';
import type { HistoryEntry } from '@keeco/shared/pluginUI/sessionHistory';
import type { ProjectSessionEntry } from '@keeco/contracts';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

declare module '@keeco/shared/pluginUI/sessionHistory' {
  interface SessionHistoryFields {
    scheduledTask?: ProjectSessionEntry['scheduledTask'];
    scheduledAt?: ProjectSessionEntry['scheduledAt'];
    scheduledTaskName?: ProjectSessionEntry['scheduledTaskName'];
    scheduledTaskId?: ProjectSessionEntry['scheduledTaskId'];
  }
}

export const automationHistory = {
  id: 'scheduled-session-list',
  title: () => interfaceCopy('定时任务运行记录'),
  Icon: spectrumIcons.calendar,
  OutlineIcon: CalendarClock,
  describe(entry: HistoryEntry) {
    if (!entry.scheduledTask && !entry.scheduledAt && !entry.scheduledTaskName) return;
    return {
      grouped: !!entry.scheduledTask,
      badge: entry.scheduledTask ? ('automation' as const) : undefined,
      groupId: entry.scheduledTaskId,
      groupName: entry.scheduledTaskName,
      timestamp: entry.scheduledAt,
      timeLabel: interfaceCopy('计划时间')
    };
  }
};
