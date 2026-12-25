import type { SessionPolicy } from '../../../../composition/session-policy.js';

export default {
  order: 40,
  value: {
    module: 'calendar',
    lookup: {
      local: {
        prepare: true,
        match: /日程|日历|行程|\b(?:calendar|schedule|appointments?)\b/iu,
        tools: ['os.events.list']
      }
    }
  } satisfies SessionPolicy
};
