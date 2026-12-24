import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 10,
  value: {
    entries: [
      { slots: ['call', 'local.admission'], id: 'keeco-office', name: '@keeco/plugins/documents' }
    ]
  } satisfies HostProfile
};
