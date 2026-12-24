import type { CreatorContribution } from './types.js';
import { sessionCapabilityModule, type PluginObject } from '@keeco/plugin-metadata';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import { CreatorRegistry } from './registry.js';

declare module '@keeco/cordis' {
  interface Context {
    creatorRegistry: CreatorRegistryHost;
  }
}

export class CreatorRegistryHost extends Service {
  constructor(
    ctx: Context,
    readonly registry: CreatorRegistry,
    readonly register: CreatorRegistry['register'] = registry.register.bind(registry)
  ) {
    super(ctx, 'creatorRegistry');
  }
}

export function createCreatorRegistryPlugin(
  registry: CreatorRegistry,
  register?: CreatorRegistry['register']
): Plugin.Object {
  return {
    name: 'keeco-creator-registry',
    apply(ctx) {
      new CreatorRegistryHost(ctx, registry, register);
    }
  };
}

export function creatorToolNames(command: string): string[] {
  return [
    'catalog',
    'create',
    'read',
    'record_requirements',
    'revise',
    'test',
    'prepare_publication'
  ].map((op) => command.replaceAll('-', '_') + '_' + op);
}

export function createCreatorContributionPlugin(
  key: string,
  contribution: CreatorContribution
): PluginObject {
  return {
    name: 'keeco-' + key,
    session: sessionCapabilityModule(
      key + '-session',
      contribution.commands.flatMap((command) => creatorToolNames(command.name)),
      contribution.commands.flatMap(({ name }) => [
        name.replaceAll('-', '_') + '_catalog',
        name.replaceAll('-', '_') + '_create'
      ])
    ),
    inject: ['creatorRegistry'],
    apply(ctx) {
      ctx.effect(() => ctx.creatorRegistry.register(contribution), key + '-contribution');
    }
  };
}
