import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 30,
  value: {
    module: 'projects',
    lookup: {
      local: {
        match: /项目|\bprojects?\b/iu,
        tools: ['project.search', 'project.read', 'project.materials.list']
      }
    }
  } satisfies SessionPolicy
};
