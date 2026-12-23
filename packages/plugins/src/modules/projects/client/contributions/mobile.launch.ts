import { applicationCatalog, type MobilePluginLaunch } from '@keeco/shared/applications/catalog';

export default {
  value: {
    hostKey: 'projects',
    application: applicationCatalog.projects
  } satisfies MobilePluginLaunch
};
