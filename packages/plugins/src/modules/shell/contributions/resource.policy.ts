import type { ResourcePolicy } from '../../../composition/resource-policy.js';
export default {
  order: 0,
  value: {
    module: 'shell',
    operations: { runCommand: 'shell.run' } as const
  } satisfies ResourcePolicy
};
