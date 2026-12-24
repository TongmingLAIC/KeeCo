import { directoryCapabilityDefinitions, directoryCapabilityIds } from '../capabilities.js';
import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 30,
  value: {
    module: 'directory',
    definitions: directoryCapabilityDefinitions,
    enterpriseOnly: directoryCapabilityIds
  } as const satisfies ToolPermissionContribution
};
