import { assetLocalization } from '@keeco/contracts';
import type { SessionCommandDefinition } from '@keeco/contracts';
import type { Plugin } from '@keeco/cordis';
import type {} from '../../composition/session-commands/registry.js';

export const planCommandDefinition: SessionCommandDefinition = {
  id: 'plan',
  command: '/plan',
  ...assetLocalization({
    name: '计划',
    description: '调查并整理实施方案，等待你审阅',
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { name: '计划', description: '调查并整理实施方案，等待你审阅' },
        en: { name: 'Plan', description: 'Investigate and prepare a plan for your review' }
      }
    }
  }),

  plugin: '@keeco/plugins/command-plan',
  version: '0.1.0',
  action: { type: 'task-mode', mode: 'plan' }
};

export const planCommandPlugin: Plugin.Object = {
  name: 'keeco-command-plan',
  inject: ['sessionCommands'],
  apply(ctx) {
    ctx.effect(() => ctx.sessionCommands.registry.register(planCommandDefinition), 'command-plan');
  }
};
