import namespace from './session.namespace.js';
import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 80,
  value: {
    module: 'interactions',
    entrypoint: '@keeco/plugins/interactions',
    owner: 'packages/plugins/src/modules/interactions',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/session-runtime', name: '会话与任务协作' },
        capabilities: namespace.value.ids
      },
      {
        provider: { id: '@keeco/genui', name: '交互界面' },
        capabilities: ['genui.catalog', 'genui.publish']
      }
    ],
    zh: {
      'genui.catalog': ['查找交互组件', '选择用于展示结果、收集输入的界面组件。'],
      'genui.publish': ['展示交互界面', '在会话中展示可操作的表单、卡片或其他交互内容。']
    },
    en: {
      'genui.catalog': [
        'Find interface components',
        'Find components for presenting results and collecting input.'
      ],
      'genui.publish': [
        'Display an interactive interface',
        'Present forms, cards and interactive content in the conversation.'
      ]
    }
  } satisfies ToolCatalogContribution
};
