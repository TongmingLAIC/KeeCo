import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { PluginServiceAccounts } from '@keeco/shared/pluginUI/connectionAccounts';
import { tencentMeetingAccountPresentation } from './accounts';
export const tencentMeetingCatalogDetail: CatalogDetailProvider = ({
  pkg,
  enabledId,
  manageAccounts
}) => {
  if (
    !['tencent-meeting', 'connector-tencent-meeting'].includes(pkg.hostKey ?? pkg.builtin ?? '') &&
    pkg.packageKey !== '@keeco/plugins/tencent-meeting'
  )
    return;
  if (!PluginServiceAccounts) return;
  return {
    accountLayout: true,
    settingsStyle: true,
    handlesDeclaredAccess: !!(enabledId || pkg.capabilityGroups?.length),
    accounts: enabledId ? (
      <PluginServiceAccounts
        provider="tencent-meeting"
        presentation={tencentMeetingAccountPresentation}
        summary={!manageAccounts}
        compact={manageAccounts}
      />
    ) : undefined
  };
};
