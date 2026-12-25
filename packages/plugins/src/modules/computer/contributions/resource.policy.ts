import type { ResourcePolicy } from '../../../composition/resource-policy.js';
export default {
  order: 0,
  value: {
    module: 'computer',
    operations: { openComputer: 'computer.open' } as const
  } satisfies ResourcePolicy
};
