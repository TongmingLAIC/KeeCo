import { assetLocalization } from '@keeco/contracts';
import type { SessionCommandDefinition } from '@keeco/contracts';
import type { Plugin } from '@keeco/cordis';
import type {} from '../../composition/session-commands/registry.js';

export const compactCommandDefinition: SessionCommandDefinition = {
  id: 'compact',
  command: '/compact',
  ...assetLocalization({
    name: '压缩',
    description: '由模型自动总结此前的对话上下文',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { name: '压缩', description: '由模型自动总结此前的对话上下文' },
        en: {
          name: 'Compact',
          description: 'Summarize earlier conversation context with the model'
        }
      }
    }
  }),

  plugin: '@keeco/plugins/command-compact',
  version: '0.1.0',
  action: { type: 'compact' }
};

export const compactCommandPlugin: Plugin.Object = {
  name: 'keeco-command-compact',
  inject: ['sessionCommands'],
  apply(ctx) {
    ctx.effect(
      () =>
        ctx.sessionCommands.registry.register(compactCommandDefinition, (input) => {
          const compact = ctx.sessionCommands.ports.compact;
          if (!compact) throw new Error('session_compaction_unavailable');
          return compact(input);
        }),
      'command-compact'
    );
  }
};
