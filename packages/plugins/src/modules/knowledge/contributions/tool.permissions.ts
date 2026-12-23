import { knowledgeCapabilityDefinitions } from '../capabilities.js';
import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 20,
  value: {
    module: 'knowledge',
    definitions: knowledgeCapabilityDefinitions
  } as const satisfies ToolPermissionContribution
};
