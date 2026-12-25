import type { PluginRegistration } from '../../../composition/mount.js';
import { createKnowledgePlugin, type KnowledgePluginOptions } from '../plugin.js';

export type { KnowledgeService } from '@keeco/knowledge';

export function knowledgeRegistration(options: KnowledgePluginOptions): PluginRegistration {
  return { name: '@keeco/plugins/knowledge', plugin: createKnowledgePlugin(options) };
}
