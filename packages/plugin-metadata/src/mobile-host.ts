import type { Context, Plugin } from '@keeco/cordis';

export interface MobilePluginFacilities {
  active(): boolean;
  probe(): Promise<void>;
  activate?(ctx: Context): Promise<() => Promise<void>>;
}

/** The native bridge owns OS access. The Cordis installation owns its activation. */
export function nativeHostPlugin(name: string) {
  return (facilities: MobilePluginFacilities): Plugin.Object => ({
    name,
    async apply(ctx) {
      if (!facilities.active()) throw new Error('plugin_host_unavailable');
      await facilities.probe();
      const activate = facilities.activate;
      if (activate) await ctx.effect(() => activate(ctx));
    }
  });
}

export { nativeHostPlugin as mobileHostPlugin };
