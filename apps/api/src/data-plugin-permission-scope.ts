import { personalAnalysis } from './personal-analysis.js';
import { pluginPermissionScope } from './plugin-permission-scope.js';
export function dataPluginPermissionScope(
  options: Omit<Parameters<typeof pluginPermissionScope>[0], 'destination' | 'capabilities'>
) {
  if (!personalAnalysis) return;
  return pluginPermissionScope({
    ...options,
    destination: personalAnalysis.destination,
    capabilities: personalAnalysis.capabilities.map((item) => item.id)
  });
}
