import {
  consoleGlyphs,
  type AdminNavigationItemDefinition
} from '@keeco/shared/menu/consoleNavigation';
import { consoleIconNames } from '../../../libraries/console/client/iconNames';

type CenterItem = Omit<AdminNavigationItemDefinition, 'icon' | 'key'> & {
  key: keyof typeof consoleIconNames.page;
};

export function buildCenterNavigation(): AdminNavigationItemDefinition[] {
  const items: CenterItem[] = [
    {
      key: 'overview',
      view: 'center',
      group: 'workbench',
      i18nKey: 'nav.center.overview',
      fallbackLabel: '首页',
      to: '/center',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'tenants',
      view: 'center',
      group: 'workbench',
      i18nKey: 'nav.center.tenants',
      fallbackLabel: '企业',
      to: '/center/workspaces',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'model-specs',
      view: 'center',
      group: 'ai-resources',
      i18nKey: 'nav.center.modelSpecs',
      fallbackLabel: '模型规格',
      to: '/center/model-specs',
      requiredAnyPermissions: ['platform.catalog.manage']
    },
    {
      key: 'instances',
      view: 'center',
      group: 'operations',
      i18nKey: 'nav.center.instances',
      fallbackLabel: '服务实例',
      to: '/center/instances',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'sandboxes',
      view: 'center',
      group: 'operations',
      i18nKey: 'nav.center.sandboxes',
      fallbackLabel: '隔离环境',
      to: '/center/sandboxes',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'usage',
      view: 'center',
      group: 'cost-governance',
      i18nKey: 'nav.center.usage',
      fallbackLabel: '用量分析',
      to: '/center/usage',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'audit',
      view: 'center',
      group: 'security-audit',
      i18nKey: 'nav.center.audit',
      fallbackLabel: '审计日志',
      to: '/center/audit',
      requiredAnyPermissions: ['platform.audit.view']
    },
    {
      key: 'login-hosts',
      view: 'center',
      group: 'platform-settings',
      i18nKey: 'nav.center.loginHosts',
      fallbackLabel: '域名与登录',
      to: '/center/login-hosts',
      requiredAnyPermissions: ['tenant.manage']
    },
    {
      key: 'branding',
      view: 'center',
      group: 'platform-settings',
      i18nKey: 'nav.center.branding',
      fallbackLabel: '网站外观',
      to: '/center/branding',
      requiredAnyPermissions: ['tenant.manage']
    }
  ];
  return items.map((item) => ({ ...item, icon: consoleGlyphs[consoleIconNames.page[item.key]] }));
}
