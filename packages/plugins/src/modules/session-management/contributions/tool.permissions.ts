import { workManagementSpecsFor } from '../../../composition/workspace-management.js';
import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 70,
  value: {
    module: 'session-management',
    delegated: workManagementSpecsFor('session').map((spec) => spec.id)
  } as const satisfies ToolPermissionContribution
};
