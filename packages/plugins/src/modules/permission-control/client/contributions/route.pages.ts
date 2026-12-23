import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: '/permission-control',
      accountTitle: '权限许可',
      load: () => import('../PermissionActivityRoute')
    },
    {
      path: ['/authorizations', '/settings/authorizations'],
      load: async () => ({
        default: (await import('../LegacyAuthorizationsRedirect')).LegacyAuthorizationsRedirect
      })
    }
  ]
} satisfies Contribution<PluginPageRoute[]>;
