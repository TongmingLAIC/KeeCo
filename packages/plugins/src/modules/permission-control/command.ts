import type { Plugin } from '@keeco/cordis';
import type {} from '../../composition/session-commands/registry.js';
import { permissionCommandDefinition } from './command-definition.js';

export { permissionCommandDefinition };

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
