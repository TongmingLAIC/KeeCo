import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { FeishuPluginPermissions } from './FeishuPluginPermissions';

export { FeishuPluginPermissions };
export const feishuCatalogDetail: CatalogDetailProvider = ({
  pkg,
  enabledId,
  resourceControls,
  renderCapabilities
}) => {
  if ((pkg.hostKey ?? pkg.builtin) !== 'feishu') return;
  return {
    accountLayout: true,
    accounts: (
      <FeishuPluginPermissions
        pkg={pkg}
        installationId={enabledId}
        resourceControls={resourceControls}
        renderCapabilities={renderCapabilities}
      />
    ),
    handlesDeclaredAccess: true,
    capabilitiesInDetails: true,
    description: copy('在会话里查阅消息和邮件、更新文档、创建任务和日程。')
  };
};
