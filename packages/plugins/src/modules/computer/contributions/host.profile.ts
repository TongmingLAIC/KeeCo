import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 70,
  value: {
    entries: [
      {
        slots: ['api.executors', 'local.computer'],
        id: 'keeco-computer',
        name: '@keeco/plugins/computer-use'
      }
    ]
  } satisfies HostProfile
};
