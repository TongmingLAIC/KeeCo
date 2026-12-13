import type { Plugin } from '@keeco/cordis';
import type { RuntimePluginProjection } from '../../composition/projection.js';
import { starmapProjection as projection } from './identity.js';

export { starmapPackage, starmapPath } from './identity.js';
export const starmapProjection = projection satisfies RuntimePluginProjection;

export function createStarmapPlugin(): Plugin.Object {
  return {
    name: 'keeco-starmap',
    apply(ctx) {
      ctx.provide(starmapProjection.uiService, { available: true });
    }
  };
}

export default createStarmapPlugin();
