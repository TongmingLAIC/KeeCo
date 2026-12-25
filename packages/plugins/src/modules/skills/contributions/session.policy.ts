import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 0,
  value: {
    module: 'skills',
    roles: [{ id: 'skill.read', sessionRole: 'skillReader' }],
    resources: ['skill.read', 'skill.list_installed']
  } satisfies SessionPolicy
};
