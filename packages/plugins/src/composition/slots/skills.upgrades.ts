import type { PluginRegistration } from '../mount.js';
import type { AkoServiceOptions } from '@keeco/skills';
export type UpgradeProvider = (options: AkoServiceOptions) => PluginRegistration;
