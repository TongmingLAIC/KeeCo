import { assetLocalization } from '@keeco/contracts';
import type { SessionCommandDefinition } from '@keeco/contracts';
import type { Plugin } from '@keeco/cordis';
import type {} from '../../composition/session-commands/registry.js';

export const executeCommandDefinition: SessionCommandDefinition = {
  id: 'execute',
  command: '/execute',
  ...assetLocalization({
    name: '执行',
    description: '按当前权限实施并验证结果',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { name: '执行', description: '按当前权限实施并验证结果' },
        en: { name: 'Running', description: 'Implement and verify within current permissions' }
      }
    }
  }),

  plugin: '@keeco/plugins/command-execute',
  version: '0.1.0',
  action: { type: 'task-mode', mode: 'execute' }
};

export const executeCommandPlugin: Plugin.Object = {
  name: 'keeco-command-execute',
  inject: ['sessionCommands'],
  apply(ctx) {
    ctx.effect(
      () => ctx.sessionCommands.registry.register(executeCommandDefinition),
      'command-execute'
    );
  }
};
