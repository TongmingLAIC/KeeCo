import type { PluginRegistration } from '../../../composition/mount.js';
import { createBrowserUseCordisPlugin } from '../cordis.js';

export function browserRegistration(
  service: Parameters<typeof createBrowserUseCordisPlugin>[0]
): PluginRegistration {
  return { name: '@keeco/plugins/browser', plugin: createBrowserUseCordisPlugin(service) };
}
