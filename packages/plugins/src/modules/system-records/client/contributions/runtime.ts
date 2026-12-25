import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import { systemRecordsPlugins } from '../../identity';
import { systemRecordsUI } from '../index';

export default {
  value: Object.values(systemRecordsPlugins).map((plugin) => ({
    pluginKey: plugin.projection.key,
    versions: [plugin.projection.version],
    create: () => systemRecordsUI(plugin)
  }))
} satisfies Contribution<RuntimeFactory[]>;
