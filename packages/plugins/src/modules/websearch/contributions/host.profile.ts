import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 40,
  value: {
    worker: ['keeco-websearch'],
    entries: [
      {
        slots: ['local.services', 'api.readers', 'local.search'],
        id: 'keeco-websearch',
        name: '@keeco/websearch'
      }
    ]
  } satisfies HostProfile
};
