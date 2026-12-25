import type { Plugin } from '@keeco/cordis';
import type { RuntimePluginProjection } from '@keeco/plugin-platform/composition/portable';
import { starmapProjection as projection } from './identity.js';

export { starmapPackage, starmapPath } from './identity.js';
export const starmapProjection = projection satisfies RuntimePluginProjection;

export function createStarmapPlugin({
  device,
  enterprise
}: {
  device?: Plugin.Object;
  enterprise?: Plugin.Object;
} = {}): Plugin.Object {
  return {
    name: 'keeco-starmap',
    ...(device?.inject ? { inject: device.inject } : {}),
    async apply(ctx, config) {
      await enterprise?.apply(ctx, config);
      await device?.apply(ctx, config);
      ctx.provide(starmapProjection.uiService, { available: true });
    }
  };
}

export default createStarmapPlugin();
