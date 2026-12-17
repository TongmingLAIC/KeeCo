import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { starmapMarketHref, useStarmapBack } from '@keeco/plugins/starmap/client';
import { AccountConnectionControls } from '@keeco/shared/pluginUI/catalogDetail';
import { ProfileUnifiedConnection } from './ProfileUnifiedConnection';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ApplicationSurface } from '../plugins/runtime';

export default function StarmapPage() {
  useInterfaceLanguage();
  const { onBack } = useStarmapBack();
  const { chrome } = useMobilePageChrome({ back: { onBack } });
  return (
    <AccountConnectionControls.Provider value={<ProfileUnifiedConnection />}>
      {chrome}
      <ApplicationSurface
        slot="resource.page"
        id="starmap.workspace"
        loadingScope="module"
        unavailableTitle={copy('KeeCo 织星')}
        unavailableManagementHref={starmapMarketHref}
      />
    </AccountConnectionControls.Provider>
  );
}
