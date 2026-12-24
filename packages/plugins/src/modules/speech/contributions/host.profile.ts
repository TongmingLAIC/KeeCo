import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 20,
  value: {
    entries: [{ slots: ['local.extensions'], id: 'keeco-speech', name: '@keeco/plugins/speech' }]
  } satisfies HostProfile
};
