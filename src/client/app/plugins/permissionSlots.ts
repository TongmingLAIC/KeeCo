import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import {
  setPermissionSlotViews,
  type PermissionSlotProvider
} from '@keeco/shared/pluginUI/permissionControlSlots';

const views = optionalContribution<PermissionSlotProvider>(
  'session.permissionSlots',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.permissionSlots.ts',
    { eager: true, import: 'default' }
  )
);
if (views) setPermissionSlotViews(views);
