import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 10,
  value: {
    worker: ['keeco-creator-registry', 'keeco-optimization-registry'],
    entries: [
      {
        slots: ['creator'],
        id: 'keeco-creation',
        name: '@keeco/plugins/authoring',
        disabled: true
      },
      { slots: ['creator'], id: 'keeco-creator-registry', name: '@keeco/creator-runtime' },
      {
        slots: ['optimizer'],
        id: 'keeco-optimization-registry',
        name: '@keeco/optimization-runtime'
      }
    ]
  } satisfies HostProfile
};
