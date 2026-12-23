import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { calendarProjection, createCalendarUIPlugin } from '../index';

export default {
  value: [
    {
      pluginKey: calendarProjection.key,
      versions: [calendarProjection.version],
      create: createCalendarUIPlugin
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
