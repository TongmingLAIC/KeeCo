import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 40,
  value: {
    module: 'directory',
    entrypoint: '@keeco/plugins/directory',
    owner: 'packages/plugins/src/modules/directory',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/identity-directory', name: '通讯录' },
        domain: '通讯录',
        capabilities: ['organization.people.search', 'organization.teams.search']
      }
    ]
  } satisfies ToolCatalogContribution
};
