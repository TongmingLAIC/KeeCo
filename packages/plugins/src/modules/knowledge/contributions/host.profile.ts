import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 50,
  value: {
    worker: ['keeco-knowledge'],
    entries: [
      {
        slots: ['api.executors', 'local.services'],
        id: 'keeco-knowledge',
        name: '@keeco/plugins/knowledge'
      }
    ]
  } satisfies HostProfile
};
