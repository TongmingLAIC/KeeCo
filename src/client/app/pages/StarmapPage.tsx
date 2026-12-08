import { starmapMarketHref } from '@keeco/plugins/starmap/client';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ApplicationSurface } from '../plugins/runtime';

export default function StarmapPage() {
  useInterfaceLanguage();
  return (
    <ApplicationSurface
      slot="resource.page"
      id="starmap.workspace"
      loadingScope="module"
      unavailableTitle={copy('KeeCo 织星')}
      unavailableManagementHref={starmapMarketHref}
    />
  );
}
