import { bundledCatalogWorkspaces } from '@keeco/plugins/catalog/client';
import { consoleCatalogDetail } from './ConsoleInstallations';
import { githubCatalogDetail } from '@keeco/plugins/github/client/catalogDetail';
import { giteeCatalogDetail } from '@keeco/plugins/gitee/client/catalogDetail';
import { tencentMeetingCatalogDetail } from '@keeco/plugins/tencent-meeting/client/catalogDetail';
import { recordingCatalogDetail } from '@keeco/plugins/meeting/client';
import { feishuCatalogDetail } from '@keeco/plugins/feishu/client/catalogDetail';
import { knowledgeSubscriptionCatalogDetail } from '@keeco/plugins/knowledge-subscription/client';
import { communityCatalogDetail } from '@keeco/plugins/linkee-community/client/catalogDetail';
import {
  memoryCatalogDetail,
  memoryOwnsCatalogLifecycle
} from '@keeco/plugins/memory/client/catalogDetail';
import { officeCatalogDetail } from '@keeco/plugins/office/client/catalogDetail';
import { starmapCatalogDetail } from '@keeco/plugins/starmap/client';
import { permissionCatalogDetail } from '@keeco/plugins/permission-control/client';
import { creationCatalogDetail } from '@keeco/plugins/authoring/client/creation';
import { modelRoutingCatalogDetail } from '@keeco/plugins/model-routing/client';
import { monitorCatalogDetail } from '@keeco/plugins/monitor/client';
import type {
  CatalogDetailContext,
  CatalogDetailContribution
} from '@keeco/shared/pluginUI/catalogDetail';

// Catalog views can be shown before installation. Only shipped browser modules register here.
// Recording settings must be discoverable before the first capture; the bridge renders an active slot.
const providers = [
  consoleCatalogDetail,
  creationCatalogDetail,
  // Preferences and retained routing records remain available while inactive; active views use the slot.
  modelRoutingCatalogDetail,
  monitorCatalogDetail,
  // The default for new tasks can be edited while the installed permission plugin is inactive.
  permissionCatalogDetail,
  recordingCatalogDetail,
  // Repository hosts show their own account row with a repository browser and authorization form.
  githubCatalogDetail,
  giteeCatalogDetail,
  tencentMeetingCatalogDetail,
  feishuCatalogDetail,
  knowledgeSubscriptionCatalogDetail,
  communityCatalogDetail,
  // The hosted memory server and its authorized connections are managed from this detail view.
  memoryCatalogDetail,
  officeCatalogDetail,
  // The detail page needs the interactive topology and connection controls from the active plugin.
  starmapCatalogDetail,
  ...bundledCatalogWorkspaces.map(({ detail }) => detail)
];
export function bundledCatalogDetail(context: CatalogDetailContext): CatalogDetailContribution {
  for (const provide of providers) {
    const detail = provide(context);
    if (detail) return detail;
  }
  return {};
}

export function bundledCatalogOwnsLifecycle(
  pkg: Pick<CatalogDetailContext['pkg'], 'builtin'>
): boolean {
  return memoryOwnsCatalogLifecycle(pkg);
}
