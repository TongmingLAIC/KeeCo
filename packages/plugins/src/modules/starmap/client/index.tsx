import { Network, Smartphone, ShieldCheck } from 'lucide-react';
import type { Plugin } from '@keeco/cordis';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAuth } from '@keeco/shared/auth';
import {
  AccountConnectionControls,
  type CatalogDetailProvider
} from '@keeco/shared/pluginUI/catalogDetail';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Link, useHref, useLinkClickHandler, useMatch, useLocation } from 'react-router-dom';
import { starmapPackage, starmapPath, starmapProjection } from '../identity';
import { isLocalOwner } from '@keeco/shared/auth/subject';

export { starmapPath, starmapProjection };
export {
  starmapConnectionHref,
  starmapMarketHref,
  starmapPackageRedirect,
  useStarmapBack
} from './marketRoute';
const detailSurfaceId = 'starmap.detail';

export const starmapCatalogDetail: CatalogDetailProvider = ({
  pkg,
  active,
  management,
  hostAccountConnection
}) => {
  if (pkg.packageKey !== starmapPackage || !active || management) return;
  return {
    overview: {
      summary: copy('连接企业与设备，管理跨网络的资源授权。'),
      highlights: [
        {
          key: 'network',
          title: copy('网络全景'),
          summary: copy('查看企业、设备和智能体的连接，定位离线节点。'),
          icon: Network
        },
        {
          key: 'pair',
          title: copy('设备配对'),
          summary: copy('出示邀请并核对数字，在不同网络之间配对。'),
          icon: Smartphone
        },
        {
          key: 'resources',
          title: copy('共享授权'),
          summary: copy('选择对方可用的资料、会话和工具，随时撤回。'),
          icon: ShieldCheck
        }
      ]
    },
    leadingSections: [
      {
        key: 'starmap',
        children: (
          <AccountConnectionControls.Provider value={hostAccountConnection}>
            <PluginSurface slot="plugin.detail" id={detailSurfaceId} />
          </AccountConnectionControls.Provider>
        )
      }
    ]
  };
};

function OpenStarmap() {
  useInterfaceLanguage();
  const href = useHref(starmapPath);
  const location = useLocation();
  const compact = useMobileForm();
  const devicesPage = useMatch('/profile/devices');
  const open = useLinkClickHandler(starmapPath, {
    state: { fromDevices: !!devicesPage }
  });
  if (compact && !devicesPage)
    return (
      <Link to={starmapPath} state={marketDetailOrigin(location)}>
        <Network size={18} aria-hidden />
        <strong>{copy('打开织星')}</strong>
      </Link>
    );
  return (
    <Button
      href={href}
      onClick={open}
      className={devicesPage ? undefined : 'starmap-launch'}
      presentation={!devicesPage ? 'catalog-primary' : undefined}
      type={devicesPage ? 'default' : 'primary'}
      icon={devicesPage ? <Network size={16} /> : undefined}
    >
      {copy('打开织星')}
    </Button>
  );
}

async function loadStarmap(workspace: 'page' | 'embedded') {
  const { default: Topology, MobileConnectionManagement } =
    await import('./ConnectionTopologyPage');
  return function Starmap() {
    const { user } = useAuth();
    const compact = useMobileForm();
    if (compact && workspace === 'embedded')
      return <MobileConnectionManagement local={isLocalOwner(user)} />;
    return <Topology local={isLocalOwner(user)} workspace={workspace} />;
  };
}

export function createStarmapUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-starmap-ui',
    inject: ['uiSurfaces'],
    apply(ctx) {
      const shared = {
        pluginKey: starmapProjection.key,
        version: starmapProjection.version,
        contractVersion: 1 as const
      };
      ctx.uiSurfaces.register(ctx, {
        ...shared,
        id: 'starmap.launch',
        slot: 'plugin.launch',
        matches: ({ pluginPackage }) => pluginPackage === starmapPackage,
        load: async () => OpenStarmap
      });
      ctx.uiSurfaces.register(ctx, {
        ...shared,
        id: detailSurfaceId,
        slot: 'plugin.detail',
        load: () => loadStarmap('embedded')
      });
      ctx.uiSurfaces.register(ctx, {
        ...shared,
        id: 'starmap.workspace',
        slot: 'resource.page',
        load: () => loadStarmap('page')
      });
    }
  };
}
