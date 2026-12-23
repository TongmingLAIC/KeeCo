import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 100,
  value: {
    module: 'projects',
    entrypoint: '@keeco/plugins/projects',
    owner: 'packages/plugins/src/modules/projects',
    status: 'migrated',
    providerNames: { 项目管理: 'Projects' },
    operationTitle: true,
    groups: [
      {
        provider: { id: '@keeco/plugins/projects', name: '项目管理' },
        domain: '项目',
        capabilities: [
          'project.search',
          'project.read',
          'project.create',
          'project.update',
          'project.archive',
          'project.restore',
          'project.materials.list',
          'project.materials.add',
          'project.materials.remove',
          'project.sessions.search'
        ]
      }
    ],
    zh: { 'project.sessions.search': ['查找项目会话', '在有权访问的项目范围内查找相关会话。'] },
    en: {
      'project.sessions.search': [
        'Find project conversations',
        'Search conversations in authorized projects.'
      ]
    }
  } satisfies ToolCatalogContribution
};
