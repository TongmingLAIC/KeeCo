import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import permissionControlProjection from '../../web-ui';
import { createPermissionRecordsUIPlugin } from '../index';

export default {
  value: [
    {
      pluginKey: permissionControlProjection.key,
      versions: [permissionControlProjection.version],
      create: ({ loadSessionHistory }) =>
        createPermissionRecordsUIPlugin(async () => {
          const [{ createActivityView }, history] = await Promise.all([
            import('../PermissionActivityView'),
            loadSessionHistory()
          ]);
          return createActivityView(history);
        })
    }
  ]
} satisfies Contribution<RuntimeFactory[]>;
