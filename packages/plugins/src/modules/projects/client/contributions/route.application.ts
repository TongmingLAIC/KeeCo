import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceApplication } from '@keeco/shared/pluginUI/routes';

export default {
  order: 110,
  value: {
    id: 'projects',
    identity: applicationCatalog.projects,
    rail: { order: 20, icon: 'projects', mobileIcon: 'project', peerView: 'projects' }
  }
} satisfies Contribution<WorkspaceApplication>;
