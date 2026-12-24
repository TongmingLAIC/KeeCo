import type { HostProfile } from '../../../composition/profiles/contributions.js';

export default {
  order: 20,
  value: {
    worker: ['keeco-automation-creator'],
    entries: [
      {
        slots: ['api.authoring'],
        id: 'keeco-automation-creator',
        name: '@keeco/automation/creator'
      },
      {
        slots: ['local.tools', 'worker', 'api.services'],
        id: 'keeco-automation',
        name: '@keeco/plugins/automation'
      },
      {
        slots: ['local.tools', 'api.authoring', 'local.skill-check'],
        id: 'keeco-automation-skills',
        name: '@keeco/automation/skills'
      }
    ]
  } satisfies HostProfile
};
