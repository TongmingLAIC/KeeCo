import namespace from './session.namespace.js';
import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 90,
  value: {
    module: 'session-management',
    entrypoint: '@keeco/plugins/session-management',
    owner: 'packages/plugins/src/modules/session-management',
    status: 'migrated',
    providerNames: { 会话管理: 'Sessions' },
    operationTitle: true,
    groups: [
      {
        provider: { id: '@keeco/session-management', name: '会话管理' },
        domain: '会话管理',
        capabilities: namespace.value.ids
      }
    ]
  } satisfies ToolCatalogContribution
};
