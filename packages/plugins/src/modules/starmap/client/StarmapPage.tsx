import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { starmapMarketHref, useStarmapBack } from './index';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';

export default function StarmapPage() {
  useInterfaceLanguage();
  const { onBack } = useStarmapBack();
  const { chrome } = useMobilePageChrome({ back: { onBack } });
  return (
    <>
      {chrome}
      <PluginSurface
        slot="resource.page"
        id="starmap.workspace"
        loadingScope="module"
        unavailableTitle={copy('KeeCo 织星')}
        unavailableManagementHref={starmapMarketHref}
      />
    </>
  );
}
