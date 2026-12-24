import type { ResourcePolicy } from '../../../composition/resource-policy.js';
import { workManagementSpecsFor } from '../../../composition/workspace-management.js';

const projectTools = new Map(
  workManagementSpecsFor('project').map((spec) => [spec.id, spec.schema])
);

export default {
  order: 0,
  value: {
    module: 'projects',
    operations: { readProjectFiles: 'projects.files.read', readProject: 'projects.read' } as const,
    web(id) {
      const schema = projectTools.get(id);
      if (schema) return { schema, domains: ['sessions'] };
    },
    boundReads: ['projects.read', 'projects.files.read']
  } satisfies ResourcePolicy
};
