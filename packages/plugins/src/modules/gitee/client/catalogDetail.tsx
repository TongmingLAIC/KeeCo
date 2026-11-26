import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { PluginServiceAccounts } from '../../connections/client/PluginServiceAccounts';
import { giteeAccountPresentation } from './accounts';
export const giteeCatalogDetail: CatalogDetailProvider = ({ pkg, enabledId, manageAccounts }) => {
  if (
    !['gitee', 'connector-gitee'].includes(pkg.hostKey ?? pkg.builtin ?? '') &&
    pkg.packageKey !== '@keeco/plugins/gitee'
  )
    return;
  return {
    accountLayout: true,
    settingsStyle: true,
    accessTitle: '代码仓库访问权限',
    handlesDeclaredAccess: !!(enabledId || pkg.capabilityGroups?.length),
    accounts: enabledId ? (
      <PluginServiceAccounts
        provider="gitee"
        presentation={giteeAccountPresentation}
        summary={!manageAccounts}
        compact={manageAccounts}
      />
    ) : undefined
  };
};
