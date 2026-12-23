import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 1,
  value: {
    module: 'files',
    lookup: { report: ['files.list'] }
  } satisfies SessionPolicy
};
