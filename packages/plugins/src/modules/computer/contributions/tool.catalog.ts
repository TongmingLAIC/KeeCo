import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 210,
  value: {
    module: 'computer',
    entrypoint: '@keeco/plugins/computer-use',
    owner: 'packages/plugins/src/modules/computer',
    status: 'migrated',
    providerNames: { 计算机: 'Computer' },
    groups: [
      {
        provider: { id: 'computer-use', name: '电脑' },
        domain: '计算机',
        capabilities: ['computer.open', 'computer.observe', 'computer.act', 'computer.close']
      }
    ],
    zh: {
      'computer.open': ['连接计算机', '连接已配置且获准使用的计算机环境。'],
      'computer.observe': ['查看计算机屏幕', '观察当前计算机屏幕及可操作内容。'],
      'computer.act': ['操作计算机', '通过点击、键盘输入等动作操作获准的计算机。'],
      'computer.close': ['结束计算机连接', '结束当前计算机操作并释放相关资源。']
    },
    en: {
      'computer.open': [
        'Connect to a computer',
        'Connect to a configured and authorized computer.'
      ],
      'computer.observe': [
        'Observe the screen',
        'Inspect the current computer screen and available controls.'
      ],
      'computer.act': [
        'Operate the computer',
        'Use clicks and keyboard input on an authorized computer.'
      ],
      'computer.close': [
        'Disconnect from a computer',
        'End the computer interaction and release its resources.'
      ]
    }
  } satisfies ToolCatalogContribution
};
