import { Camera, Globe, PenLine } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@keeco/components/basic/Controls';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAuth } from '../../shared/auth';
import { authSubjectId } from '../../shared/auth/subject';
import { apiGet } from '../../shared/api/client';
import type { SurfaceProps } from '../../shared/pluginUI/index';
import { useSessionPluginCatalog } from '../plugins/catalog/useSessionPlugins';
import { pluginCatalog } from '../pages/pluginLibraryPresentation';
import { pluginCatalogKey } from '../pages/pluginDirectory';
import { catalogStatus } from '../pages/PluginCatalogStatus';
import type { CatalogInstall } from '../pages/capabilityInventory';
import { loadStandardPluginPackages } from '../pages/standardPluginPackages';
import {
  webOpsActionCopy,
  webOpsNodeState,
  webOpsPrefill,
  webOpsSessionItem,
  type WebOpsNodeState
} from './webOpsModel';
import './WebOpsDock.css';

const dockActions = [
  {
    id: 'appweave.capture',
    product: 'appweave',
    label: '织语录制',
    icon: Camera
  },
  {
    id: 'klein.draft',
    product: 'klein',
    label: '拓镜起草',
    icon: PenLine
  }
] as const;

/**
 * Web 操作 dock above the composer: prefill only. Every button stages an
 * instruction the person still reviews and sends, so operations keep walking
 * the ordinary session approval chain.
 */
export default function WebOpsDock(props: SurfaceProps) {
  const language = useInterfaceLanguage();
  const { user, status } = useAuth();
  const subject = authSubjectId(user);
  const authenticated = status === 'authenticated' && !!subject;
  // The packages key must stay identical to HomeWelcome's so the large catalog
  // payload is fetched once for the whole app; the dock only adds installations.
  const directory = useQuery({
    queryKey: ['plugin-installations', subject, user?.tenantId, 'home-packages'],
    queryFn: ({ signal }) => loadStandardPluginPackages(signal),
    enabled: authenticated,
    retry: false,
    staleTime: 300_000
  });
  const installations = useQuery({
    queryKey: ['plugin-installations', subject, user?.tenantId, 'webops-installations'],
    queryFn: ({ signal }) =>
      apiGet<CatalogInstall[]>('/api/v1/standard-plugins/installations', { signal }),
    enabled: authenticated,
    retry: false,
    staleTime: 120_000
  });
  const catalog = useSessionPluginCatalog(authenticated);
  if (!authenticated) return null;
  // The dock stays mounted while its sources read, so the composer row never
  // loses its entry without explanation.
  if (directory.isPending || installations.isPending || catalog.isPending)
    return (
      <div className="webops-dock" role="toolbar" aria-label={interfaceCopy('Web 操作')}>
        <Button type="text" loading disabled>
          {interfaceCopy('正在加载')}
        </Button>
      </div>
    );
  const items = catalog.data?.items;
  const packages = directory.data
    ? pluginCatalog(directory.data.packages, directory.data.offers)
    : [];
  const activeInstallations = (installations.data ?? []).filter(
    (row) => row.installation.observedState !== 'tombstoned'
  );
  const buttons = dockActions.flatMap((action) => {
    const pkg = packages.find((entry) => pluginCatalogKey(entry) === action.product);
    if (!pkg || !props.composerPrefill) return [];
    const item = webOpsSessionItem(pkg, items);
    const state: WebOpsNodeState = webOpsNodeState(
      catalogStatus(activeInstallations, pkg),
      pkg,
      item
    );
    if (state !== 'ready') return [];
    const description = webOpsActionCopy(pkg, action.id, language)?.description;
    const Icon = action.icon;
    // Ready means the session catalog already publishes a usable selection;
    // carrying it with the prefill is what turns the instruction into a real
    // session operation instead of prose the model cannot route. Without a
    // usable selection the button would be a dead end, so it stays hidden.
    if (!item?.selection || !item.selection.operations.length) return [];
    const attach = { selection: item.selection, operations: item.selection.operations };
    return [
      <Button
        key={action.id}
        type="text"
        title={description}
        onClick={() => props.composerPrefill?.(webOpsPrefill(action.id), attach)}
      >
        <Icon size={16} aria-hidden />
        {interfaceCopy(action.label)}
      </Button>
    ];
  });
  if (props.composerToolOpen)
    buttons.push(
      <Button
        key="webops-run"
        type="text"
        title={interfaceCopy('打开即时浏览器标签页，在会话里直接控制网页')}
        onClick={() => props.composerToolOpen?.('browser')}
      >
        <Globe size={16} aria-hidden />
        {interfaceCopy('即时浏览器')}
      </Button>
    );
  if (!buttons.length) return null;
  return (
    <div className="webops-dock" role="toolbar" aria-label={interfaceCopy('Web 操作')}>
      {buttons}
    </div>
  );
}
