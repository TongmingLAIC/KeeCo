import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 10,
  value: {
    module: 'project-files',
    start: ['project.capability.verify', 'project.capability.run']
  } satisfies SessionPolicy
};
