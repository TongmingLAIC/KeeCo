import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 240,
  value: {
    module: 'memory',
    entrypoint: '@keeco/plugins/memory',
    owner: 'packages/plugins/src/modules/memory',
    status: 'migrated',
    providerNames: { 记忆: 'Memory' },
    groups: [
      {
        provider: { id: '@keeco/memory', name: '记忆' },
        domain: '记忆',
        capabilities: ['memory.read', 'memory.write']
      }
    ],
    zh: {
      'memory.read': ['读取已保存的记忆', '查找当前有权使用的记忆，结合已有信息提供帮助。'],
      'memory.write': ['保存与更新记忆', '将适合保留的信息写入记忆，供后续有权访问的任务使用。']
    },
    en: {
      'memory.read': ['Read saved memories', 'Retrieve memories available to the current task.'],
      'memory.write': ['Save memories', 'Store useful information for future authorized tasks.']
    }
  } satisfies ToolCatalogContribution
};
