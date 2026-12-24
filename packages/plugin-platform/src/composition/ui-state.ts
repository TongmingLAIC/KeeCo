import type { PluginClientModule } from '@keeco/contracts';
import type { HostRoute } from '@keeco/contracts/host-route';
import type { Composition } from './mount.js';

/** Read-only projection; neither UI bindings nor their generations grant execution rights. */
export function createUIPluginStateReader(incarnation: string, snapshot: Composition['snapshot']) {
  return () => ({
    bindings: snapshot().flatMap(({ runtime }) =>
      runtime?.ui
        ? [
            {
              pluginKey: runtime.key,
              version: runtime.version,
              active: runtime.ui.active,
              generation:
                runtime.ui.active && runtime.ui.generation !== null
                  ? `${incarnation}:${runtime.ui.generation}`
                  : null
            }
          ]
        : []
    )
  });
}

export type UIPluginBinding = ReturnType<
  ReturnType<typeof createUIPluginStateReader>
>['bindings'][number] & { installationId?: string; moduleId?: string };

export interface UIPluginStateRouteContext {
  snapshot(): { bindings: UIPluginBinding[] };
  /** Applies the facts only this host can read to the bindings and returns its client modules. */
  host(bindings: UIPluginBinding[]): Promise<PluginClientModule[] | undefined>;
}

export const uiPluginStateRoute: HostRoute<UIPluginStateRouteContext> = {
  method: 'GET',
  path: '/api/v1/ui-plugins',
  operation: 'runtime.ui.snapshot',
  async handler(ctx) {
    const { bindings } = ctx.snapshot();
    const modules = await ctx.host(bindings);
    return { bindings, ...(modules && { modules }) };
  }
};
