import { githubCatalogDetail } from '@keeco/plugins/github/client/catalogDetail';
import { giteeCatalogDetail } from '@keeco/plugins/gitee/client/catalogDetail';
import { tencentMeetingCatalogDetail } from '@keeco/plugins/tencent-meeting/client/catalogDetail';
import { recordingCatalogDetail } from '@keeco/plugins/meeting/client';
import { connectionCatalogDetail } from '@keeco/plugins/connections/client/catalogDetail';
import { feishuCatalogDetail } from '@keeco/plugins/feishu/client/catalogDetail';
import { knowledgeSubscriptionCatalogDetail } from '@keeco/plugins/knowledge-subscription/client';
import { communityCatalogDetail } from '@keeco/plugins/linkee-community/client/catalogDetail';
import { memoryCatalogDetail } from '@keeco/plugins/memory/client/catalogDetail';
import { officeCatalogDetail } from '@keeco/plugins/office/client/catalogDetail';
import { permissionCatalogDetail } from '@keeco/plugins/permission-control/client';
import type {
  CatalogDetailContext,
  CatalogDetailContribution
} from '@keeco/shared/pluginUI/catalogDetail';

// Catalog views can be shown before installation. Only shipped browser modules register here.
// Recording settings must be discoverable before the first capture; the bridge renders an active slot.
const providers = [
  // The default for new tasks can be edited while the installed permission plugin is inactive.
  permissionCatalogDetail,
  recordingCatalogDetail,
  connectionCatalogDetail,
  githubCatalogDetail,
  giteeCatalogDetail,
  tencentMeetingCatalogDetail,
  feishuCatalogDetail,
  knowledgeSubscriptionCatalogDetail,
  communityCatalogDetail,
  memoryCatalogDetail,
  officeCatalogDetail
];
export function bundledCatalogDetail(context: CatalogDetailContext): CatalogDetailContribution {
  for (const provide of providers) {
    const detail = provide(context);
    if (detail) return detail;
  }
  return {};
}
