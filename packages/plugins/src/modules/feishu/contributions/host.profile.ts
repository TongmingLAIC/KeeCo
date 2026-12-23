import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 10,
  value: {
    entries: [
      {
        slots: ['local.resources'],
        id: 'keeco-feishu-calendar-containers',
        name: '@keeco/plugins/feishu/calendar-containers',
        companionOf: 'feishu'
      }
    ]
  } satisfies HostProfile
};
