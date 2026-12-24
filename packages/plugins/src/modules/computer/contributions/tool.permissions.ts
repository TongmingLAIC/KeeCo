import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 80,
  value: {
    module: 'computer',
    resources: [
      {
        prefix: 'computer.',
        guardDispatch: true,
        setting: 'computer.open',
        managedTools: ['computer.open', 'computer.observe', 'computer.act', 'computer.close']
      }
    ]
  } as const satisfies ToolPermissionContribution
};
