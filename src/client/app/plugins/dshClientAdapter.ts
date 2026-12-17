import type { Context, Plugin } from '@keeco/cordis';
import type { ComponentType } from 'react';
import type { SurfaceProps, UISurfaceRegistry } from '@keeco/shared/pluginUI';
import type { ClientModuleDescriptor } from './clientModules';

/** Versioned DSH list-slot contracts whose owner props KeeCo can supply. */
export const dshClientSlots: Readonly<Record<string, string>> = {
  'conversation.composer.dock': 'session.composer.dock'
};

/** Adapt the factory's service contract; all effects still belong to a local Cordis Fiber. */
export function dshClientPlugin(
  module: unknown,
  descriptor: ClientModuleDescriptor,
  registry: UISurfaceRegistry
): Plugin.Object {
  if (!module || typeof module !== 'object')
    throw new Error('DSH Client factory must export a plugin');
  const source = module as { default?: unknown; inject?: unknown; apply?: unknown };
  const plugin = (source.default ?? source) as { inject?: unknown; apply?: unknown };
  if (
    typeof plugin.apply !== 'function' ||
    (plugin.inject !== undefined &&
      (!Array.isArray(plugin.inject) || plugin.inject.some((name) => name !== 'slots')))
  )
    throw new Error('DSH Client plugin requires an unsupported service contract');
  const apply = plugin.apply as (ctx: Context) => unknown;
  return {
    name: `dsh-client:${descriptor.moduleId}`,
    apply(ctx) {
      const slot = (name: string) => {
        const mapped = dshClientSlots[name];
        if (!mapped) throw new Error(`DSH Client slot requires an adapter: ${name}`);
        return mapped;
      };
      const slots = {
        inject(name: string, effect: () => (() => void) | Iterable<() => void>) {
          slot(name);
          return ctx.effect(effect);
        },
        register(
          options: { name: string; id: string; order?: number; [key: string]: unknown },
          component: ComponentType<SurfaceProps>
        ) {
          if (
            Object.keys(options).some((key) => !['name', 'id', 'order'].includes(key)) ||
            typeof options.id !== 'string' ||
            !options.id ||
            typeof component !== 'function'
          )
            throw new Error('DSH Client slot registration requires an unsupported contract');
          return registry.register(ctx, {
            id: `${descriptor.installationId}:${options.id}`,
            installationId: descriptor.installationId,
            slot: slot(options.name),
            pluginKey: descriptor.moduleId,
            version: descriptor.version,
            contractVersion: 1,
            ...(options.order === undefined ? {} : { order: options.order }),
            load: async () => component
          });
        }
      };
      const scope = ctx.isolate('slots');
      scope.provide('slots', slots);
      return apply(scope);
    }
  };
}
