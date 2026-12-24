import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 30,
  value: {
    module: 'knowledge',
    entrypoint: '@keeco/plugins/knowledge',
    owner: 'packages/plugins/src/modules/knowledge',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/knowledge', name: '知识库' },
        domain: '知识',
        capabilities: ['knowledge.search', 'knowledge.bases.search', 'knowledge.sources.read']
      }
    ]
  } satisfies ToolCatalogContribution
};
