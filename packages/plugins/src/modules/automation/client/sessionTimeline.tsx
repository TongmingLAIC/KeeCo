import type { SessionItemView } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { record } from '@keeco/shared/pluginUI/callValues';
import type { TimelinePresentation } from '@keeco/shared/pluginUI/timelinePresentation';
import { ScheduledTaskCard, type ScheduledTaskView } from './ScheduledTaskCard';
import './ScheduledTaskCard.css';

import { scheduledTaskOrigin as origin } from './sessionApproval';
function scheduledTask(item: SessionItemView) {
  return (record(record(item.payload)?.scheduledTask) ?? {}) as ScheduledTaskView;
}

export const automationTimeline = {
  input: {
    origin,
    text: (item) =>
      interfaceCopy('定时任务「{{v0}}」已触发', { v0: scheduledTask(item).name ?? '' }),
    View({ item }) {
      const payload = record(item.payload);
      const note = payload?.text ?? payload?.excerpt;
      return (
        <ScheduledTaskCard
          task={scheduledTask(item)}
          note={typeof note === 'string' ? note : undefined}
          rejected={payload?.rejected === true}
        />
      );
    }
  },
  attentionSources: (head, reply) =>
    record(head?.payload)?.origin === origin || record(reply?.payload)?.automationReply === true
} satisfies TimelinePresentation;
