import type { Plugin } from '@keeco/cordis';
import type { SystemRecordsPlugin } from '../identity';

export const systemRecordsUI = ({
  packageKey,
  projection
}: SystemRecordsPlugin): Plugin.Object => ({
  name: `${projection.key}-ui`,
  inject: ['uiSurfaces'],
  apply(ctx) {
    ctx.uiSurfaces.register(ctx, {
      id: `${projection.key}.access`,
      slot: 'plugin.launch',
      pluginKey: projection.key,
      version: projection.version,
      contractVersion: 1,
      matches: ({ pluginPackage, installationId }) =>
        pluginPackage === packageKey && !!installationId,
      load: async () => (await import('./SystemAccess')).default
    });
  }
});
