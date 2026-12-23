import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    { path: '/contacts', accountTitle: '我的联系人', load: () => import('../PersonalContactsPage') }
  ]
} satisfies Contribution<PluginPageRoute[]>;
