import type { Plugin } from '@keeco/cordis';

export interface ResourceExposure {
  readonly available: boolean;
  readonly service: object;
  probe(): Promise<void>;
}
/** The host owns shared storage and sessions. The Loader owns this feature exposure. */
export function createHostResourcePlugin(options: {
  name: string;
  provide: `${string}PluginHost`;
  service: object;
  probe?(): Promise<void>;
}): Plugin.Object {
  return {
    name: options.name,
    provide: [options.provide],
    async apply(ctx) {
      await options.probe?.();
      let active = true;
      ctx.effect(() => () => {
        active = false;
      });
      ctx.provide(options.provide, {
        get available() {
          return active;
        },
        service: options.service,
        async probe() {
          if (!active) throw new Error('plugin_resource_unavailable');
          await options.probe?.();
          if (!active) throw new Error('plugin_resource_unavailable');
        }
      } satisfies ResourceExposure);
    }
  };
}
