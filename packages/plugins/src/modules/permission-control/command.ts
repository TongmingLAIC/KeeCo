import { assetLocalization } from '@keeco/contracts';
import type { SessionCommandDefinition } from '@keeco/contracts';
import type { Plugin } from '@keeco/cordis';
import type {} from '../session-commands/registry.js';

export const permissionCommandDefinition: SessionCommandDefinition = {
  id: 'permission',
  command: '/permission',
  ...assetLocalization({
    name: '权限',
    description: '切换操作批准方式',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { name: '权限', description: '切换操作批准方式' },
        en: { name: 'Permissions', description: 'Choose how actions are approved' }
      }
    }
  }),

  plugin: '@keeco/plugins/permission-control',
  version: '0.1.0',
  action: { type: 'permission' }
};

export const permissionCommandPlugin: Plugin.Object = {
  name: 'keeco-permission-control-command',
  inject: ['sessionCommands'],
  apply(ctx) {
    ctx.effect(
      () => ctx.sessionCommands.registry.register(permissionCommandDefinition),
      'command-permission'
    );
  }
};
