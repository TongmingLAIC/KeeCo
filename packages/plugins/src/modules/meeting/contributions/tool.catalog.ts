import { meetingTools } from '../tool-contract.js';
import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 60,
  value: {
    module: 'meeting',
    entrypoint: '@keeco/plugins/meeting',
    owner: 'packages/plugins/src/modules/meeting',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/meeting', name: '会议' },
        capabilities: Object.values(meetingTools)
      }
    ]
  } satisfies ToolCatalogContribution
};
