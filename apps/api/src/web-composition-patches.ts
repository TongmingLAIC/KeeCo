import type { AppConfig } from '@keeco/config';
import { profileEntries, type CompositionPatch } from '@keeco/plugins/composition';

/** Match the PostgreSQL host's native mounts when it declares its API role.
 * An explicit operator override still has to match a live Fiber at admission. */
export function webCompositionPatches(config: AppConfig): CompositionPatch[] {
  const inactive = [
    // The Creation workbench is mounted by the personal-local host.
    'keeco-creation',
    // The Web host registers the provider modules for these external applications.
    'keeco-connector-github',
    'keeco-connector-gitee',
    ...profileEntries('evaluation.benchmark').map((entry) => entry.id)
  ];
  if (!config.browserUse) inactive.push('keeco-browser');
  if (!config.computerUse) inactive.push('keeco-computer');
  if (!config.sandbox && !config.opensandbox) inactive.push('keeco-sandbox');
  return [...inactive.map((id) => ({ id, disabled: true })), ...config.composition.api];
}
