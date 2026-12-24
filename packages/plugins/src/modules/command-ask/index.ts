import { assetLocalization } from '@keeco/contracts';
import type { SessionCommandDefinition } from '@keeco/contracts';
import type { Plugin } from '@keeco/cordis';
import type {} from '../../composition/session-commands/registry.js';

export const askCommandDefinition: SessionCommandDefinition = {
  id: 'ask',
  command: '/ask',
  ...assetLocalization({
    name: '问答',
    description: '读取资料、理解代码，不修改项目',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { name: '问答', description: '读取资料、理解代码，不修改项目' },
        en: {
          name: 'Q&A',
          description: 'Read materials and understand code without editing the project'
        }
      }
    }
  }),

  plugin: '@keeco/plugins/command-ask',
  version: '0.1.0',
  action: { type: 'task-mode', mode: 'ask' }
};

export const askCommandPlugin: Plugin.Object = {
  name: 'keeco-command-ask',
  inject: ['sessionCommands'],
  apply(ctx) {
    ctx.effect(() => ctx.sessionCommands.registry.register(askCommandDefinition), 'command-ask');
  }
};
