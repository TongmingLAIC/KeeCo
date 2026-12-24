import { modelOperationIds } from '../tool-contract.js';
import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 70,
  value: {
    module: 'model-routing',
    entrypoint: '@keeco/plugins/model-routing',
    owner: 'packages/plugins/src/modules/model-routing',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/session-runtime', name: '会话与任务协作' },
        capabilities: Object.values(modelOperationIds)
      }
    ]
  } satisfies ToolCatalogContribution
};
