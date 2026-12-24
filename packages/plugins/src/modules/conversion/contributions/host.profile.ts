import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 50,
  value: {
    entries: [{ slots: ['api.readers'], id: 'keeco-conversion', name: '@keeco/conversion' }]
  } satisfies HostProfile
};
