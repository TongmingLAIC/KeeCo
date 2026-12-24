import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 10,
  value: {
    entries: [
      {
        slots: ['api.services', 'local.extensions', 'mobile'],
        id: 'KeeCoMem',
        name: '@keeco/plugins/memory'
      }
    ]
  } satisfies HostProfile
};
