import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 21,
  value: {
    worker: ['keeco-connectors-gitee', 'keeco-connector-gitee'],
    entries: [
      {
        slots: ['api.connections', 'local.connections'],
        id: 'keeco-connector-gitee',
        name: '@keeco/plugins/connections/gitee',
        companionOf: 'gitee'
      }
    ]
  } satisfies HostProfile
};
