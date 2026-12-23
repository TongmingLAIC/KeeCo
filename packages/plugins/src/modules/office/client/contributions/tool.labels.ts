export default {
  value: {
    aliases: { 'KeeCo Office': 'KeeCo-Office' },
    hideObject: (name: string) => name.startsWith('office_'),
    verbs: {
      startgeneration: '规划文档',
      generatepage: '生成页面',
      updateoutline: '调整大纲',
      listproposals: '查看提案',
      office_inspect: '阅读',
      office_render: '阅读',
      office_open: '打开',
      office_create: '创建',
      office_compose: '编写',
      office_propose: '提案',
      office_listproposals: '查看提案',
      office_confirm: '确认',
      office_transact: '写入',
      office_export: '导出',
      office_undo: '撤销',
      office_capabilities: '查看能力'
    }
  }
};
