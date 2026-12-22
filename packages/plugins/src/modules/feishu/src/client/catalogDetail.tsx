import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { FeishuMobile } from './FeishuMobile';
export { FeishuMobile };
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
  if (hostCapability('mobileRuntime'))
    return {
      accounts: enabledId ? <FeishuMobile key={enabledId} /> : null,
      handlesDeclaredAccess: true,
      description: copy('在本机连接飞书，查看我负责的任务和日程。')
    };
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
