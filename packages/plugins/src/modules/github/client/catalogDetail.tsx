import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { PluginServiceAccounts } from '../../connections/client/PluginServiceAccounts';
import { githubAccountPresentation } from './accounts';
export const githubCatalogDetail: CatalogDetailProvider = ({ pkg, enabledId, manageAccounts }) => {
  if (
    !['github', 'connector-github'].includes(pkg.hostKey ?? pkg.builtin ?? '') &&
    pkg.packageKey !== '@keeco/plugins/github'
  )
    return;
  return {
    accountLayout: true,
    settingsStyle: true,
    accessTitle: '代码仓库访问权限',
    handlesDeclaredAccess: !!(enabledId || pkg.capabilityGroups?.length),
    accounts: enabledId ? (
      <PluginServiceAccounts
        provider="github"
        presentation={githubAccountPresentation}
        summary={!manageAccounts}
        compact={manageAccounts}
      />
    ) : undefined
  };
};
