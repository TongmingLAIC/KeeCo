import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 170,
  value: {
    module: 'workflows',
    entrypoint: '@keeco/plugins/workflows',
    owner: 'packages/plugins/src/modules/workflows',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/workflow-authoring', name: '工作流' },
        domain: '工作流',
        capabilities: [
          'workflow-authoring.list',
          'workflow-authoring.read',
          'workflow-authoring.create',
          'workflow-authoring.update_draft',
          'workflow-authoring.validate',
          'workflow-authoring.catalog',
          'workflow-authoring.snapshot',
          'workflow-authoring.patch',
          'workflow-authoring.check'
        ]
      }
    ],
    zh: {
      'workflow-authoring.list': ['查找工作流草稿', '查找当前有权管理的工作流。'],
      'workflow-authoring.read': ['读取工作流草稿', '查看工作流的配置内容和草稿版本。'],
      'workflow-authoring.create': ['创建工作流草稿', '新建工作流草稿，保存后不会自动发布或运行。'],
      'workflow-authoring.update_draft': [
        '修改工作流草稿',
        '修改工作流的内容，保存时检查版本冲突。'
      ],
      'workflow-authoring.validate': [
        '校验工作流草稿',
        '检查工作流草稿是否符合规范，并列出需要修正的问题。'
      ]
    },
    en: {
      'workflow-authoring.list': ['Workflow · Find drafts', 'Find authorized drafts.'],
      'workflow-authoring.read': [
        'Workflow · Read a draft',
        'Read configuration and draft version.'
      ],
      'workflow-authoring.create': [
        'Workflow · Create a draft',
        'Create a draft without automatically publishing or running it.'
      ],
      'workflow-authoring.update_draft': [
        'Workflow · Edit a draft',
        'Update draft content with version conflict checks.'
      ],
      'workflow-authoring.validate': [
        'Workflow · Validate a draft',
        'Check the draft specification and report problems.'
      ]
    }
  } satisfies ToolCatalogContribution
};
