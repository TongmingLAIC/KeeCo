import { lazy, Suspense } from 'react';
import { HostFeatureBoundary } from '@keeco/components/advanced/HostFeatureBoundary';
import './capabilities/CapabilityOverlays.css';
import { entityIdSchema } from '@keeco/contracts/interaction/identity';
import { memoryMarketRoute } from '@keeco/plugins/memory/client/marketRoute';
import { officeMarketRoute } from '@keeco/plugins/office/client/marketRoute';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { ConfigProvider, ContentState } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { CapabilitiesWorkspace } from '../workspace/CapabilitiesWorkspace';
import { capabilitySection } from '../workspace/capabilitySections';
import { marketPanelHref } from '../workspace/marketPanel';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { capabilityHref, capabilityMarketPath } from './capabilities/capabilityNavigation';
import { PluginAuthorizationList } from './PluginAuthorizationList';
import { PluginLibraryPage } from './PluginLibraryPage';
import { modelRoutingManagement } from '@keeco/plugins/model-routing/client';

const WorkflowLibraryPage = lazy(() =>
  import('./WorkflowLibraryPage').then((module) => ({ default: module.WorkflowLibraryPage }))
);
const CreatorCenterPage = lazy(() =>
  import('./creator/CreatorCenterPage').then((module) => ({
    default: module.CreatorCenterPage
  }))
);

const overlayPresentation = { classNames: { root: 'capability-overlay keeco-sectioned-overlay' } };

/** Dock-panel mode: the market renders inside a tool panel tab. */
export default function CapabilitiesPage({ embedded = false }: { embedded?: boolean }) {
  return (
    <ConfigProvider modal={overlayPresentation} drawer={overlayPresentation}>
      <CapabilityPageContent embedded={embedded} />
    </ConfigProvider>
  );
}

function CapabilityPageContent({ embedded = false }: { embedded?: boolean }) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const location = useLocation();
  const [params] = useSearchParams();
  const panel = useWorkspaceMainTabs();
  const owner = user?.kind === 'local-owner' ? user.ownerId : user?.accountId;
  const management = location.pathname.startsWith('/settings/capabilities/');
  // The market surface retired into the session window's market main tab: a
  // legacy /market link hands its category and query to the session window,
  // and hosts without the main-tab host keep rendering the page themselves.
  if (!embedded && !management && panel)
    return (
      <Navigate
        replace
        to={marketPanelHref(location.pathname, location.search)}
        state={location.state}
      />
    );
  if (status !== 'authenticated' || !owner)
    return <ContentState layout="fill" title={copy('正在确认身份')} busy />;

  // Previously issued assistant messages linked to the registry with an exact
  // source/version. Continue their review in the original session.
  if (
    location.pathname === '/market/skills' &&
    params.has('hubAsset') &&
    params.has('hubSource') &&
    params.has('hubVersion')
  ) {
    const session = params.get('hubSession');
    const query = new URLSearchParams();
    for (const key of ['hubAsset', 'hubSource', 'hubVersion']) query.set(key, params.get(key)!);
    if (!session || entityIdSchema.safeParse(session).success)
      return <Navigate replace to={`/session${session ? '/' + session : ''}?${query}`} />;
  }
  const pluginPage =
    !management && (memoryMarketRoute(location, params) ?? officeMarketRoute(location, params));
  if (pluginPage)
    return <CapabilitiesWorkspace embedded={embedded}>{pluginPage}</CapabilitiesWorkspace>;
  const category = capabilitySection(capabilityMarketPath(location.pathname))?.key;
  if (category === 'creator') {
    // The creator center is a workspace of its own and has no management view.
    if (management) return <Navigate replace to="/market/creator" />;
    return (
      <CapabilitiesWorkspace embedded={embedded}>
        <Suspense fallback={<ContentState layout="fill" busy title={copy('正在读取目录')} />}>
          <CreatorCenterPage key={JSON.stringify([owner, user?.tenantId])} />
        </Suspense>
      </CapabilitiesWorkspace>
    );
  }
  if (category === 'workflows') {
    if (params.has('plugin'))
      return (
        <Navigate
          replace
          state={location.state}
          to={capabilityHref(
            params,
            { panel: params.has('member') || params.has('installation') ? 'workflow' : null },
            '/market/plugins'
          )}
        />
      );
    return (
      <CapabilitiesWorkspace embedded={embedded}>
        <HostFeatureBoundary feature="workflowCatalog">
          <Suspense fallback={<ContentState layout="fill" busy title={copy('正在读取工作流')} />}>
            <WorkflowLibraryPage key={JSON.stringify([owner, user?.tenantId])} />
          </Suspense>
        </HostFeatureBoundary>
      </CapabilitiesWorkspace>
    );
  }
  if (management && category === 'plugins' && params.get('plugin') === modelRoutingManagement.key)
    return <Navigate replace state={location.state} to={modelRoutingManagement.href} />;
  if (management && category === 'plugins' && params.get('plugin'))
    return (
      <Navigate replace state={location.state} to={capabilityHref(params, {}, '/market/plugins')} />
    );
  if (management && category === 'plugins') return <PluginAuthorizationList />;
  if (!category)
    return (
      <Navigate
        to={management ? '/settings/capabilities/plugins' : '/market/plugins'}
        replace
        state={location.state}
      />
    );
  const page = (
    <PluginLibraryPage
      key={JSON.stringify([owner, user?.tenantId, category])}
      category={category}
      management={management}
    />
  );
  return management ? page : <CapabilitiesWorkspace embedded={embedded}>{page}</CapabilitiesWorkspace>;
}
