import type { Plugin } from '@keeco/cordis';
import { computerProjection } from '../identity';
export { computerProjection };

export function createComputerUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-device-execution-ui',
    inject: ['uiSurfaces'],
    apply(ctx) {
      ctx.uiSurfaces.register(ctx, {
        id: 'computer.launch',
        pluginKey: computerProjection.key,
        version: computerProjection.version,
        contractVersion: 1,
        slot: 'plugin.launch',
        matches: ({ pluginPackage, installationId }) =>
          pluginPackage === '@keeco/plugins/computer' && !!installationId,
        load: async () => (await import('./DeviceInformation')).default
      });
    }
  };
}
