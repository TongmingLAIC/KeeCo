import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 10,
  value: {
    entries: [{ slots: ['platform'], id: 'keeco-system-one', name: '@keeco/plugins/system-one' }]
  } satisfies HostProfile
};
