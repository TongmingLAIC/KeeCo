import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 40,
  value: {
    module: 'personal-todos',
    lookup: {
      local: { prepare: true, match: /待办|\b(?:my )?to-?dos?\b/iu, tools: ['todos.read'] }
    }
  } satisfies SessionPolicy
};
