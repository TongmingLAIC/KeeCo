import type { PluginRegistration } from '../../../composition/mount.js';
import { createWebSearchPlugin, type WebSearchOptions } from '@keeco/websearch';

export function webSearchRegistration(options: WebSearchOptions): PluginRegistration {
  return { name: '@keeco/websearch', plugin: createWebSearchPlugin(options), config: {} };
}
