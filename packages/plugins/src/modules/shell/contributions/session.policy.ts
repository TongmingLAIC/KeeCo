import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 5,
  value: {
    module: 'shell',
    start: ['shell.run', 'shell.wait']
  } satisfies SessionPolicy
};
