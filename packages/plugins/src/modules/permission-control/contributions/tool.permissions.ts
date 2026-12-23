import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';
import { executionPolicy } from '../execution.js';
import { modeRequiresToolApproval, toolPermissionRule } from '../rule.js';

export default {
  order: 100,
  value: {
    module: 'permission-control',
    approval: {
      confirmsNetwork: executionPolicy.confirmsNetwork,
      modeRequiresToolApproval,
      dispatchConfirmation(input) {
        const rule = toolPermissionRule(input);
        if (rule === 'mandatory') return 'mandatory';
        return rule === 'ask' || rule === 'review' ? 'operation' : null;
      }
    }
  } satisfies ToolPermissionContribution
};
