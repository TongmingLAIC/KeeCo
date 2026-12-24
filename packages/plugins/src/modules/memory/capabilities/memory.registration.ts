import type { PluginRegistration } from '../../../composition/mount.js';
import {
  createMemoryPlugin,
  KEECO_MEM_PLUGIN_NAME,
  memoryConfigSchema,
  type MemoryPluginDeps
} from '../plugin.js';
import { memoryProjection } from '../public.js';

export function memoryRegistration(deps: MemoryPluginDeps): PluginRegistration {
  return {
    name: '@keeco/plugins/memory',
    projection: memoryProjection,
    plugin: createMemoryPlugin(deps),
    config: memoryConfigSchema.parse({})
  };
}

export const memoryPluginId = KEECO_MEM_PLUGIN_NAME;
