import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 250,
  value: {
    module: 'automation',
    entrypoint: '@keeco/plugins/automation',
    owner: 'packages/automation',
    status: 'migrated',
    groups: [
      {
        provider: { id: '@keeco/automation', name: '自动化' },
        domain: '自动化',
        capabilities: [
          'automation.catalog',
          'automation.list',
          'automation.create',
          'automation.guide',
          'automation.get',
          'automation.update',
          'automation.pause',
          'automation.resume',
          'automation.delete',
          'automation.runs'
        ]
      }
    ],
    zh: {
      'automation.guide': ['读取自动化技能', '读取自动化技能。'],
      'automation.get': ['查看任务详情', '查看任务详情。'],
      'automation.update': ['修改定时任务', '修改定时任务。'],
      'automation.pause': ['暂停定时任务', '暂停定时任务。'],
      'automation.resume': ['恢复定时任务', '恢复定时任务。'],
      'automation.delete': ['删除定时任务', '删除定时任务。'],
      'automation.runs': ['查看运行记录', '查看运行记录。'],
      'automation.catalog': ['查找自动化执行对象', '查看可用于定时任务的智能体和插件方案。'],
      'automation.create': ['创建定时任务', '按确认的时间与执行内容创建自动化任务。'],
      'automation.list': ['查看定时任务', '查阅当前有权访问的自动化任务。']
    },
    en: {
      'automation.guide': ['Read automation skill', 'Read automation skill.'],
      'automation.get': ['Read task', 'Read task.'],
      'automation.update': ['Update task', 'Update task.'],
      'automation.pause': ['Pause task', 'Pause task.'],
      'automation.resume': ['Resume task', 'Resume task.'],
      'automation.delete': ['Delete task', 'Delete task.'],
      'automation.runs': ['Read task runs', 'Read task runs.'],
      'automation.catalog': [
        'Find automation agents',
        'Find agents available for scheduled tasks.'
      ],
      'automation.create': [
        'Create a scheduled task',
        'Create an automation with confirmed timing and instructions.'
      ],
      'automation.list': ['List scheduled tasks', 'Read authorized scheduled tasks.']
    }
  } satisfies ToolCatalogContribution
};
