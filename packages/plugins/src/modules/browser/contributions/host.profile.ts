import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 60,
  value: {
    entries: [{ slots: ['api.executors'], id: 'keeco-browser', name: '@keeco/plugins/browser' }]
  } satisfies HostProfile
};
