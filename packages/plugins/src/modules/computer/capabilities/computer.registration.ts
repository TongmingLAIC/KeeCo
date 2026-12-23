import type { PluginRegistration } from '../../../composition/mount.js';
import { createComputerUseCordisPlugin } from '../cordis.js';

export function computerRegistration(
  ...args: Parameters<typeof createComputerUseCordisPlugin>
): PluginRegistration {
  return { name: '@keeco/plugins/computer-use', plugin: createComputerUseCordisPlugin(...args) };
}
