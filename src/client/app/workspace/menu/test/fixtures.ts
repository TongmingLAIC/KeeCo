import {
  platformApplications,
  platformAliases
} from '@keeco/plugins/platform-console/client/applications';
import {
  tenantApplications,
  tenantAliases
} from '@keeco/plugins/tenant-console/client/applications';
import { createMenuRegistry } from '../registry';

export const platformMenu = { applications: platformApplications, aliases: platformAliases };
export const tenantMenu = { applications: tenantApplications, aliases: tenantAliases };
export const testConsoleMenus = [platformMenu, tenantMenu];
export const testRegistry = createMenuRegistry(testConsoleMenus);
