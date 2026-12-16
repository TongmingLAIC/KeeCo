export const systemOneProjection = {
  key: 'keeco.system-one',
  version: '0.1.0',
  management: {
    name: 'System One',
    consequence: '停用后，任务继续执行。需要决策模型审查的操作将改为请你确认。',
    href: '/market/plugins?plugin=%40keeco%2Fplugins%2Fsystem-one'
  }
} as const;
