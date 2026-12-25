import type { SessionPolicy } from '../../../../composition/session-policy.js';

export default {
  order: 40,
  value: {
    module: 'desktop-reminders',
    lookup: {
      local: {
        prepare: true,
        match: /待办|提醒|\b(?:reminders?|(?:my )?to-?dos?)\b/iu,
        tools: ['os.reminders.list']
      }
    }
  } satisfies SessionPolicy
};
