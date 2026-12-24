import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 190,
  value: {
    module: 'agents',
    entrypoint: '@keeco/plugins/agents',
    owner: 'packages/plugins/src/modules/agents',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/agent-authoring', name: '智能体创作' },
        domain: '智能体',
        capabilities: [
          'agent-authoring.list',
          'agent-authoring.read',
          'agent-authoring.create',
          'agent-authoring.update_draft',
          'agent-authoring.validate'
        ]
      },
      {
        provider: { id: '@keeco/agent-creator', name: '智能体创建' },
        domain: '智能体',
        capabilities: [
          'agent_creator_catalog',
          'agent_creator_create',
          { id: 'agent_creator_read', planEvidence: true },
          'agent_creator_record_requirements',
          'agent_creator_revise',
          'agent_creator_test',
          'agent_creator_prepare_publication'
        ]
      },
      {
        provider: { id: '@keeco/agent-optimizer', name: '智能体优化' },
        domain: '智能体',
        capabilities: [
          'agent_optimize_catalog',
          { id: 'agent_optimize_read', planEvidence: true },
          'agent_optimize_record_requirements',
          'agent_optimize_configure'
        ]
      }
    ],
    zh: {
      agent_creator_catalog: [
        '智能体 · 查找创建资源',
        '查看创建智能体所需且当前可用的工具与资源。'
      ],
      agent_creator_create: ['智能体 · 保存创建草稿', '将智能体的创建要求保存为草稿，尚不发布。'],
      agent_creator_prepare_publication: [
        '智能体 · 准备发布确认',
        '整理智能体的发布信息，交由你确认。'
      ],
      agent_creator_read: ['智能体 · 查看创建进度', '查看智能体草稿、测试和发布准备的状态。'],
      agent_creator_record_requirements: [
        '智能体 · 记录创建要求',
        '整理你对智能体的功能、行为和使用范围的要求。'
      ],
      agent_creator_revise: ['智能体 · 修订创建草稿', '根据反馈修改智能体创建草稿。'],
      agent_creator_test: ['智能体 · 测试创建草稿', '测试智能体草稿并返回结果，测试不代表已发布。'],
      agent_optimize_catalog: ['智能体 · 查看优化资源', '查找可用于智能体优化的资源。'],
      agent_optimize_configure: ['智能体 · 配置优化任务', '为智能体设置优化目标与执行条件。'],
      agent_optimize_read: ['智能体 · 查看优化进度', '读取智能体优化任务的进度和已完成结果。'],
      agent_optimize_record_requirements: [
        '智能体 · 记录优化要求',
        '整理你希望智能体改善的能力与表现。'
      ],
      'agent-authoring.list': ['查找智能体草稿', '查找当前有权管理的智能体。'],
      'agent-authoring.read': ['读取智能体草稿', '查看智能体的配置内容和草稿版本。'],
      'agent-authoring.create': ['创建智能体草稿', '新建智能体草稿，保存后不会自动发布或运行。'],
      'agent-authoring.update_draft': ['修改智能体草稿', '修改智能体的内容，保存时检查版本冲突。'],
      'agent-authoring.validate': [
        '校验智能体草稿',
        '检查智能体草稿是否符合规范，并列出需要修正的问题。'
      ]
    },
    en: {
      agent_creator_catalog: [
        'Agent · Find creation resources',
        'Find available tools and resources for authoring.'
      ],
      agent_creator_create: [
        'Agent · Save a creation draft',
        'Save creation requirements as an unpublished draft.'
      ],
      agent_creator_prepare_publication: [
        'Agent · Prepare publication confirmation',
        'Prepare publication details for user confirmation.'
      ],
      agent_creator_read: [
        'Agent · Read creation progress',
        'Read draft, test and publication preparation status.'
      ],
      agent_creator_record_requirements: [
        'Agent · Record creation requirements',
        'Record requested behavior, features and scope.'
      ],
      agent_creator_revise: [
        'Agent · Revise a creation draft',
        'Revise the draft according to feedback.'
      ],
      agent_creator_test: [
        'Agent · Test a creation draft',
        'Test a draft and report results without publishing.'
      ],
      agent_optimize_catalog: [
        'Agent · Find optimization resources',
        'Find resources available for optimization.'
      ],
      agent_optimize_configure: [
        'Agent · Configure optimization',
        'Set optimization goals and execution requirements.'
      ],
      agent_optimize_read: [
        'Agent · Read optimization progress',
        'Read optimization status and completed results.'
      ],
      agent_optimize_record_requirements: [
        'Agent · Record optimization requirements',
        'Record the behavior and capabilities to improve.'
      ],
      'agent-authoring.list': ['Agent · Find drafts', 'Find authorized drafts.'],
      'agent-authoring.read': ['Agent · Read a draft', 'Read configuration and draft version.'],
      'agent-authoring.create': [
        'Agent · Create a draft',
        'Create a draft without automatically publishing or running it.'
      ],
      'agent-authoring.update_draft': [
        'Agent · Edit a draft',
        'Update draft content with version conflict checks.'
      ],
      'agent-authoring.validate': [
        'Agent · Validate a draft',
        'Check the draft specification and report problems.'
      ]
    }
  } satisfies ToolCatalogContribution
};
