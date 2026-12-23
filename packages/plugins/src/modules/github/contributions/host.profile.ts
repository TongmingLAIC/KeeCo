import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 20,
  value: {
    worker: ['keeco-connectors-github', 'keeco-connector-github'],
    entries: [
      {
        slots: ['api.connections', 'local.connections'],
        id: 'keeco-connector-github',
        name: '@keeco/plugins/connections/github',
        companionOf: 'github'
      }
    ]
  } satisfies HostProfile
};
