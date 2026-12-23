import { workManagementSpecsFor } from '../../../composition/workspace-management.js';
import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 60,
  value: {
    module: 'projects',
    delegated: workManagementSpecsFor('project').map((spec) => spec.id)
  } as const satisfies ToolPermissionContribution
};
