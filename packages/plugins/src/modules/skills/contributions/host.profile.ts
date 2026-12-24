import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 30,
  value: {
    entries: [
      { slots: ['api.services', 'local.services'], id: 'keeco-skills', name: '@keeco/skills' }
    ]
  } satisfies HostProfile
};
