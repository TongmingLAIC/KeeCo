import { useContext, type ReactNode } from 'react';
import { PluginConnectionOverview } from '@keeco/components/advanced/market/PluginAccountRow';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { FeishuMobile } from './FeishuMobile';
export { FeishuMobile };
import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { FeishuPluginPermissions } from './FeishuPluginPermissions';

export { FeishuPluginPermissions };
function FeishuCatalogAccounts({ children }: { children: ReactNode }) {
  const overview = useContext(PluginConnectionOverview);
  if (overview) return children;
  return (
    <PluginConnectionOverview.Provider
      value={{ scope: copy('飞书账号'), permission: copy('按需授权') }}
    >
      {children}
    </PluginConnectionOverview.Provider>
  );
}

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
  const accounts = (
    <FeishuPluginPermissions
      pkg={pkg}
      installationId={enabledId}
      resourceControls={resourceControls}
      renderCapabilities={renderCapabilities}
    />
  );
  return {
    accountLayout: true,
    accounts: enabledId ? <FeishuCatalogAccounts>{accounts}</FeishuCatalogAccounts> : accounts,
    handlesDeclaredAccess: true,
    capabilitiesInDetails: true,
    description: copy('连接飞书账号，管理授权和查看调用记录。')
  };
};
