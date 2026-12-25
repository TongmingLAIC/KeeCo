import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 30,
  value: {
    entries: [
      {
        slots: ['api.resources', 'local.tools', 'local.skill-check'],
        id: 'keeco-coding',
        name: '@keeco/plugins/coding'
      }
    ]
  } satisfies HostProfile
};
