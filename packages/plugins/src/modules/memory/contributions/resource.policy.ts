import type { ResourcePolicy } from '../../../composition/resource-policy.js';

export default {
  order: 0,
  value: { module: 'memory', boundReads: ['memory.read'] } satisfies ResourcePolicy
};
