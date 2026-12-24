import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 180,
  value: {
    module: 'skills',
    entrypoint: '@keeco/plugins/skills',
    owner: 'packages/plugins/src/modules/skills',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/skill-authoring', name: '技能创作与管理' },
        domain: '技能',
        capabilities: [
          'skill.read',
          'skill.list_installed',
          'skill-hub.search',
          'skill-hub.request_install',
          'skills-admin.list_skills',
          'skills-admin.get_skill',
          'skills-admin.create_skill',
          'skills-admin.update_skill',
          'skills-admin.get_skill_draft',
          'skills-admin.save_skill_draft',
          'skills-admin.get_skill_revision',
          'skills-admin.create_evaluation_suite',
          'skills-admin.get_evaluation_suite',
          'skills-admin.create_candidate',
          'skills-admin.evaluate_candidate',
          'skills-admin.optimize_skill',
          'skills-admin.get_optimization_report',
          'skills-admin.get_candidate',
          'skills-admin.list_evaluation_reports',
          'skills-admin.request_skill_upgrade'
        ]
      },
      {
        provider: { id: '@keeco/skill-creator', name: '技能创建' },
        domain: '技能',
        capabilities: [
          'skill_creator_catalog',
          'skill_creator_create',
          { id: 'skill_creator_read', planEvidence: true },
          'skill_creator_record_requirements',
          'skill_creator_revise',
          'skill_creator_test',
          'skill_creator_prepare_publication'
        ]
      },
      {
        provider: { id: '@keeco/skill-optimizer', name: '技能优化' },
        domain: '技能',
        capabilities: [
          'skill_optimize_catalog',
          { id: 'skill_optimize_read', planEvidence: true },
          'skill_optimize_record_requirements',
          'skill_optimize_configure'
        ]
      }
    ],
    zh: {
      'skill.list_installed': [
        '查看已安装技能和可用版本',
        '读取当前用户的技能注册中心，支持按名称或来源查找。'
      ],
      'skill-hub.search': ['查找可安装的技能', '按名称或用途搜索社区目录和公开仓库。'],
      'skill-hub.request_install': [
        '下载并预览技能',
        '在当前会话查看来源、版本和包内容，供你确认安装。'
      ],
      'skill.read': ['读取技能说明', '查看技能的使用方法和要求，帮助智能体正确执行。'],
      'skills-admin.create_candidate': ['创建技能候选版本', '为技能准备一个待评测的候选版本。'],
      'skills-admin.create_evaluation_suite': [
        '创建技能评测集',
        '整理用于检验技能效果的评测任务。'
      ],
      'skills-admin.create_skill': ['新建技能', '创建技能记录并开始编写。'],
      'skills-admin.evaluate_candidate': ['评测技能候选版本', '运行评测，检查候选技能的表现。'],
      'skills-admin.get_candidate': ['读取技能候选版本', '查看候选版本的内容和状态。'],
      'skills-admin.get_evaluation_suite': ['读取技能评测集', '查阅评测任务及评判要求。'],
      'skills-admin.get_optimization_report': ['查看技能优化报告', '了解优化过程和已产生的结果。'],
      'skills-admin.get_skill': ['查看技能信息', '读取技能的基本信息。'],
      'skills-admin.get_skill_draft': ['读取技能草稿', '查看技能当前尚未发布的草稿。'],
      'skills-admin.get_skill_revision': ['读取技能历史版本', '查看指定版本的技能内容。'],
      'skills-admin.list_evaluation_reports': ['查看技能评测报告', '查阅已有评测结果和记录。'],
      'skills-admin.list_skills': ['查找技能', '查找当前资源范围内可管理的技能。'],
      'skills-admin.optimize_skill': ['启动技能优化', '根据确定的要求执行技能优化。'],
      'skills-admin.request_skill_upgrade': [
        '申请技能升级',
        '提交技能版本升级请求，保留原有确认流程。'
      ],
      'skills-admin.save_skill_draft': ['保存技能草稿', '保存尚未发布的技能修改。'],
      'skills-admin.update_skill': ['修改技能信息', '更新技能的基本信息。'],
      skill_creator_catalog: ['技能 · 查找创建资源', '查看创建技能所需且当前可用的工具与资源。'],
      skill_creator_create: ['技能 · 保存创建草稿', '将技能的创建要求保存为草稿，尚不发布。'],
      skill_creator_prepare_publication: [
        '技能 · 准备发布确认',
        '整理技能的发布信息，交由你确认。'
      ],
      skill_creator_read: ['技能 · 查看创建进度', '查看技能草稿、测试和发布准备的状态。'],
      skill_creator_record_requirements: [
        '技能 · 记录创建要求',
        '整理你对技能的功能、行为和使用范围的要求。'
      ],
      skill_creator_revise: ['技能 · 修订创建草稿', '根据反馈修改技能创建草稿。'],
      skill_creator_test: ['技能 · 测试创建草稿', '测试技能草稿并返回结果，测试不代表已发布。'],
      skill_optimize_catalog: ['技能 · 查看优化资源', '查找可用于技能优化的资源。'],
      skill_optimize_configure: ['技能 · 配置优化任务', '为技能设置优化目标与执行条件。'],
      skill_optimize_read: ['技能 · 查看优化进度', '读取技能优化任务的进度和已完成结果。'],
      skill_optimize_record_requirements: [
        '技能 · 记录优化要求',
        '整理你希望技能改善的能力与表现。'
      ]
    },
    en: {
      'skill.list_installed': [
        'List installed skills and usable versions',
        'Read the skill registry by name or source.'
      ],
      'skill-hub.search': [
        'Find installable skills',
        'Search community catalogs and public repositories by name or purpose.'
      ],
      'skill-hub.request_install': [
        'Download and preview skills',
        'Review the source, version and package in this conversation before confirming installation.'
      ],
      'skill.read': ['Read skill instructions', 'Read how and when to use a skill.'],
      'skills-admin.create_candidate': [
        'Create a skill candidate',
        'Prepare a skill candidate for evaluation.'
      ],
      'skills-admin.create_evaluation_suite': [
        'Create a skill evaluation suite',
        'Prepare tasks for evaluating skill quality.'
      ],
      'skills-admin.create_skill': ['Create a skill', 'Create a skill record and begin authoring.'],
      'skills-admin.evaluate_candidate': [
        'Evaluate a skill candidate',
        'Run evaluation tasks against a candidate skill.'
      ],
      'skills-admin.get_candidate': [
        'Read a skill candidate',
        'Read candidate content and status.'
      ],
      'skills-admin.get_evaluation_suite': [
        'Read a skill evaluation suite',
        'Read evaluation tasks and assessment requirements.'
      ],
      'skills-admin.get_optimization_report': [
        'Read a skill optimization report',
        'Read optimization progress and results.'
      ],
      'skills-admin.get_skill': [
        'Read skill information',
        'Read a skill’s names, descriptions and profile.'
      ],
      'skills-admin.get_skill_draft': ['Read a skill draft', 'Read unpublished skill content.'],
      'skills-admin.get_skill_revision': [
        'Read a skill revision',
        'Read a specified historical skill version.'
      ],
      'skills-admin.list_evaluation_reports': [
        'List skill evaluation reports',
        'Read existing evaluation records and results.'
      ],
      'skills-admin.list_skills': ['Find skills', 'Find skills available in the authorized scope.'],
      'skills-admin.optimize_skill': [
        'Optimize a skill',
        'Run skill optimization under confirmed requirements.'
      ],
      'skills-admin.request_skill_upgrade': [
        'Request a skill upgrade',
        'Request a version upgrade using the existing confirmation process.'
      ],
      'skills-admin.save_skill_draft': [
        'Save a skill draft',
        'Save unpublished changes to a skill.'
      ],
      'skills-admin.update_skill': [
        'Update skill information',
        'Update the names and descriptions of a skill.'
      ],
      skill_creator_catalog: [
        'Skill · Find creation resources',
        'Find available tools and resources for authoring.'
      ],
      skill_creator_create: [
        'Skill · Save a creation draft',
        'Save creation requirements as an unpublished draft.'
      ],
      skill_creator_prepare_publication: [
        'Skill · Prepare publication confirmation',
        'Prepare publication details for user confirmation.'
      ],
      skill_creator_read: [
        'Skill · Read creation progress',
        'Read draft, test and publication preparation status.'
      ],
      skill_creator_record_requirements: [
        'Skill · Record creation requirements',
        'Record requested behavior, features and scope.'
      ],
      skill_creator_revise: [
        'Skill · Revise a creation draft',
        'Revise the draft according to feedback.'
      ],
      skill_creator_test: [
        'Skill · Test a creation draft',
        'Test a draft and report results without publishing.'
      ],
      skill_optimize_catalog: [
        'Skill · Find optimization resources',
        'Find resources available for optimization.'
      ],
      skill_optimize_configure: [
        'Skill · Configure optimization',
        'Set optimization goals and execution requirements.'
      ],
      skill_optimize_read: [
        'Skill · Read optimization progress',
        'Read optimization status and completed results.'
      ],
      skill_optimize_record_requirements: [
        'Skill · Record optimization requirements',
        'Record the behavior and capabilities to improve.'
      ]
    }
  } satisfies ToolCatalogContribution
};
