import type { ResourcePolicy } from '../../../composition/resource-policy.js';
export default {
  order: 0,
  value: {
    module: 'project-files',
    operations: { runProjectProcess: 'project.process.run' } as const
  } satisfies ResourcePolicy
};
