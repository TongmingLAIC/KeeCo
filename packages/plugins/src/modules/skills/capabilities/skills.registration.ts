import type { PluginRegistration } from '../../../composition/mount.js';
import { createSkillsPlugin, type AkoServiceOptions } from '@keeco/skills';

export function skillsRegistration(options: AkoServiceOptions): PluginRegistration {
  return { name: '@keeco/skills', plugin: createSkillsPlugin(options) };
}
