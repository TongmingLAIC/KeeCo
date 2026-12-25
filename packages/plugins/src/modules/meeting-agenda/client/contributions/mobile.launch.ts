import { applicationCatalog, type MobilePluginLaunch } from '@keeco/shared/applications/catalog';

export default {
  value: {
    hostKey: 'agenda',
    application: applicationCatalog.agenda,
    requires: 'meetingAgenda'
  } satisfies MobilePluginLaunch
};
