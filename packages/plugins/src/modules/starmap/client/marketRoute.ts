import { useMarketDetailBack } from '@keeco/components/advanced/market/MarketDetailBack';
import { storedBuiltinPackageName } from '@keeco/contracts';
import { useLocation, useNavigate } from 'react-router-dom';
import type { ConnectionSection } from '@keeco/plugins/connections/client/catalogDetail';
import { marketPluginsPath, marketRootPath } from '@keeco/shared/menu/marketRoutes';
import { starmapPackage } from '../identity';

export const starmapMarketHref = `${marketPluginsPath}?plugin=${encodeURIComponent(starmapPackage)}`;
export const starmapConnectionHref = (section: ConnectionSection) =>
  `${starmapMarketHref}&connections=${section}`;

export function useStarmapBack() {
  const { state } = useLocation();
  const navigate = useNavigate();
  const path =
    state?.fromDevices === true
      ? '/profile/devices?view=topology'
      : state?.marketReturnTo?.pathname === marketRootPath
        ? marketRootPath
        : starmapMarketHref;
  const replace = path === marketRootPath;
  const back = useMarketDetailBack(() => navigate(path, { replace }));
  return { path, replace, onBack: back.onBack };
}

export function starmapPackageRedirect(packageKey: string): string | undefined {
  switch (storedBuiltinPackageName(packageKey)) {
    case '@keeco/plugins/device-link':
      return starmapConnectionHref('devices');
    case '@keeco/plugins/enterprise-link':
      return starmapConnectionHref('enterprise');
  }
}
