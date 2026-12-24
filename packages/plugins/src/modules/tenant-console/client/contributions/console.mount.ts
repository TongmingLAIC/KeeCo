import workspaceMark from '@keeco/shared/assets/spectrum/team-24.svg';
export default {
  value: {
    key: 'tenant-console',
    icon: workspaceMark,
    packageKey: '@keeco/plugins/tenant-console',
    installationScope: 'enterprise',
    paths: ['/console', '/tenant'],
    name: { 'zh-CN': '租户控制台', en: 'Tenant console' },
    summary: {
      'zh-CN':
        '在桌面浏览器中管理空间资源与费用。企业管理台还可管理成员、分配资源授权和查看审计日志。',
      en: 'Manage workspace resources and costs in a desktop browser. Organizations can also manage members, grant resource access and review audit logs.'
    }
  }
} as const;
