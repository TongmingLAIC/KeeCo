import deploymentMark from '@keeco/shared/assets/spectrum/settings-24.svg';
import workspaceMark from '@keeco/shared/assets/spectrum/team-24.svg';

// These reserved URL prefixes and package identities belong to the Web host ABI.
export const consoleMounts = [
  {
    key: 'platform-console',
    icon: deploymentMark,
    packageKey: '@keeco/plugins/platform-console',
    installationScope: 'deployment',
    paths: ['/platform', '/center'],
    name: { 'zh-CN': '平台管理', en: 'Platform administration' },
    summary: {
      'zh-CN': '管理 Web 部署中的企业、登录方式和模型。',
      en: 'Manage organizations, sign-in methods and models on a Web deployment.'
    }
  },
  {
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
] as const;
