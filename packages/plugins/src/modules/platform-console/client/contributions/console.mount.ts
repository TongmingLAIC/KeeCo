import deploymentMark from '@keeco/shared/assets/spectrum/settings-24.svg';
export default {
  value: {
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
  }
} as const;
