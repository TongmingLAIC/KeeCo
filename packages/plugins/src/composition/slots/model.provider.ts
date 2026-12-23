import type { PluginRegistration } from '../mount.js';
import type { BuiltinToolContribution } from '../../modules/types.js';

import type { ModelToolOwners } from '../../libraries/model/tools.js';
export interface ModelProvider {
  packageKey: string;
  installed<T extends { revision: { packageKey: string } }>(
    rows: readonly T[],
    active: (entry: T) => boolean
  ): boolean;
  register(plugin: PluginRegistration['plugin']): PluginRegistration;
  tools(resolve: () => ModelToolOwners | null): BuiltinToolContribution[];
}
