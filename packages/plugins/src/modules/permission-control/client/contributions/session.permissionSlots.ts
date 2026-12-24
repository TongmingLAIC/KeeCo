import type { PermissionSlotProvider } from '@keeco/shared/pluginUI/permissionControlSlots';
import permissionControlProjection from '../../web-ui';
import { registerPermissionViews } from '../index';

export default {
  value: {
    bundledPluginKey: permissionControlProjection.key,
    moduleId: '@keeco/plugins/permission-control/client',
    version: permissionControlProjection.version,
    register: registerPermissionViews
  } satisfies PermissionSlotProvider
};
