import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 160,
  value: {
    module: 'shell',
    entrypoint: '@keeco/plugins/shell',
    owner: 'packages/plugins/src/modules/shell',
    status: 'migrated',
    providerNames: { 命令执行: 'Command execution' },
    groups: [
      {
        provider: { id: '@keeco/shell', name: '命令执行' },
        domain: '命令',
        capabilities: ['shell.run', 'shell.wait', 'shell.stop']
      }
    ],
    zh: {
      'shell.run': [
        '执行本机脚本',
        '在当前会话的工作范围内执行脚本并保存改动，可申请 HTTPS 访问。'
      ],
      'shell.wait': ['读取命令输出', '读取当前会话命令的输出和退出状态。'],
      'shell.stop': ['停止命令', '停止当前会话中正在运行的脚本。']
    },
    en: {
      'shell.run': [
        'Run a local script',
        'Run a shell script in the scope of the session and persist its changes.'
      ],
      'shell.wait': ['Read command output', 'Check the current output and exit status.'],
      'shell.stop': ['Stop command', 'Stop a running script in this session.']
    }
  } satisfies ToolCatalogContribution
};
