import type { Plugin } from '@keeco/cordis';
import type { SurfaceProps } from '@keeco/shared/pluginUI/index';
import { connectionRequestSurface } from './useConnectionRequests';
export { connectionRequestSurface, useConnectionRequests } from './useConnectionRequests';

export function createConnectionsUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-connections-ui',
    inject: ['uiSurfaces'],
    apply(ctx) {
      ctx.uiSurfaces.register(ctx, {
        ...connectionRequestSurface,
        version: '0.1.0',
        contractVersion: 1,
        load: async () => {
          const { SessionConnectionRequiredCard } = await import('./SessionConnectionRequiredCard');
          return ({ connection }: SurfaceProps) =>
            connection ? <SessionConnectionRequiredCard {...connection} /> : null;
        }
      });
    }
  };
}
