import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 40,
  value: {
    module: 'meeting-agenda',
    lookup: {
      local: {
        match: /日程|日历|行程|\b(?:calendar|agenda|appointments?)\b/iu,
        tools: ['agenda.events.read'],
        prepare: true
      }
    }
  } satisfies SessionPolicy
};
