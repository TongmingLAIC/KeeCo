import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 10,
  value: {
    module: 'authoring',
    entrypoint: '@keeco/plugins/authoring',
    owner: 'packages/plugins/src/modules/authoring',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/authoring', name: '资源创作' },
        capabilities: [
          'creation.catalog',
          'creation.read',
          'creation.import',
          'creation.generate',
          'creation.edit'
        ]
      }
    ]
  } satisfies ToolCatalogContribution
};
