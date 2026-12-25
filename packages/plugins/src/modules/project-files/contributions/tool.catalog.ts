import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 140,
  value: {
    module: 'project-files',
    entrypoint: '@keeco/plugins/project-files',
    owner: 'packages/plugins/src/modules/project-files',
    status: 'migrated',
    providerNames: { 项目文件: 'Project files' },
    groups: [
      {
        provider: { id: '@keeco/project-workspace', name: '项目文件与执行环境' },
        domain: '命令',
        capabilities: [
          'project.capability.verify',
          'project.capability.run',
          'project.process.run',
          { id: 'project.process.review', planEvidence: true }
        ]
      },
      {
        provider: { id: '@keeco/project-workspace', name: '项目文件与执行环境' },
        domain: '项目',
        capabilities: ['project.environment.review', 'project.environment.prepare']
      },
      {
        provider: { id: '@keeco/project-workspace', name: '项目文件与执行环境' },
        capabilities: [
          'device.files.devices',
          'device.files.grants',
          'device.files.list',
          'device.material.receive',
          'device.material.status',
          'device.material.resume',
          'device.material.abort',
          'device.sync.grants',
          'device.sync.pull',
          'device.sync.read',
          'device.sync.content',
          'device.sync.import',
          'device.handoff.grants',
          'device.handoff.receive',
          'device.handoff.status',
          'device.handoff.abort'
        ]
      }
    ],
    zh: {
      'project.process.review': [
        '查看项目执行记录',
        '读取命令结果、源码依据和同步状态，不启动或重放命令。'
      ]
    },
    en: {
      'project.process.review': [
        'Read project execution records',
        'Read command results, source evidence and synchronization state without replaying commands.'
      ]
    }
  } satisfies ToolCatalogContribution
};
