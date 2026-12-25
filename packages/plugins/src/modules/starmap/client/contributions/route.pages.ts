import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';
import { starmapPath } from '../../identity';

export default {
  value: [{ path: starmapPath, accountTitle: 'KeeCo 织星', load: () => import('../StarmapPage') }]
} satisfies Contribution<PluginPageRoute[]>;
