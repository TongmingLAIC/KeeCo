import { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { HostFeatureBoundary } from '@keeco/components/advanced/HostFeatureBoundary';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import './capabilities/CapabilityOverlays.css';
import { entityIdSchema } from '@keeco/contracts/interaction/identity';
import { bundledCatalogWorkspaces } from '@keeco/plugins/catalog/client';
import { memoryMarketRoute } from '@keeco/plugins/memory/client/marketRoute';
import { officeMarketRoute } from '@keeco/plugins/office/client/marketRoute';
import { catalogPackageRedirect } from '../plugins/catalog/managementContributions';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import { MobilePluginDetail } from './capabilities/MobilePluginDetail';
import { MobileCapabilities } from './capabilities/MobileCapabilities';
import { TemplateUnavailable } from './TemplateUnavailable';
import {
  MobileInstalledCapabilities,
  MobileMemberDetail
} from './capabilities/MobileInstalledCapabilities';
import { ConfigProvider, ContentState } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { CapabilitiesWorkspace, CapabilityCatalogHeader } from '../workspace/CapabilitiesWorkspace';
import { capabilitySection } from '../workspace/capabilitySections';
import { marketPanelHref } from '../workspace/marketPanel';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { capabilityHref, capabilityMarketPath } from './capabilities/capabilityNavigation';
import { PluginAuthorizationList } from './PluginAuthorizationList';
import { PluginLibraryPage } from './PluginLibraryPage';
import { modelRoutingManagement } from '@keeco/plugins/model-routing/client';
import { authSubjectId } from '@keeco/shared/auth/subject';

const WorkflowLibraryPage = lazy(() =>
  import('./WorkflowLibraryPage').then((module) => ({ default: module.WorkflowLibraryPage }))
);
const ModelServiceCatalogPage = lazy(() => import('../model-services/ModelServiceCatalogPage'));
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
  const { t } = useTranslation();
  const { user, status } = useAuth();
  const native = hostCapability('mobileRuntime');
  const mobile = useMobileForm() || native;
  const location = useLocation();
  const [params] = useSearchParams();
  const panel = useWorkspaceMainTabs();
  const management = location.pathname.startsWith('/settings/capabilities/');
  const owner = authSubjectId(user);
  if (status === 'unauthenticated')
    return <GuestAccessEmpty description={t('auth.catalogAfterLogin')} />;
  if (status === 'loading' || !owner)
    return <ContentState layout="fill" title={copy('正在确认身份')} busy />;

  // The /market surface retired into the session window's market main tab:
  // a unified-workspace host hands the address over (the panel tab honors it
  // through its private router); hosts without the main-tab host keep the
  // standalone page. The management views keep their settings surface.
  if (panel && !embedded && !management)
    return (
      <Navigate
        replace
        state={location.state}
        to={marketPanelHref(location.pathname, location.search)}
      />
    );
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
  if (
    native &&
    (location.pathname === '/market/templates' || params.get('section') === 'templates')
  )
    return <TemplateUnavailable />;
  const pluginPage =
    !management && (memoryMarketRoute(location, params) ?? officeMarketRoute(location, params));
  if (pluginPage)
    return <CapabilitiesWorkspace embedded={embedded}>{pluginPage}</CapabilitiesWorkspace>;
  if (mobile && location.pathname === marketRootPath && !params.has('plugin'))
    return <MobileCapabilities key={JSON.stringify([owner, user?.tenantId])} />;
  const category = capabilitySection(capabilityMarketPath(location.pathname))?.key;
  if (!category && !management) {
    const workspace = bundledCatalogWorkspaces.find(({ path }) => path === location.pathname);
    if (workspace)
      return (
        <CapabilitiesWorkspace embedded={embedded}>
          <Suspense fallback={<ContentState layout="fill" busy title={copy('正在读取目录')} />}>
            <workspace.Page
              key={JSON.stringify([owner, user?.tenantId])}
              Header={CapabilityCatalogHeader}
            />
          </Suspense>
        </CapabilitiesWorkspace>
      );
  }
  if (native && category !== 'plugins' && category !== 'workflows' && params.has('plugin'))
    return (
      <Navigate replace state={location.state} to={capabilityHref(params, {}, '/market/plugins')} />
    );
  if (native && !params.has('plugin')) {
    if (category === 'creator' || category === 'workflows')
      return <Navigate replace to={marketRootPath} />;
    if (category === 'models')
      return (
        <Navigate
          replace
          to="/settings/models?tab=services"
          state={{ settingsReturnTo: marketRootPath }}
        />
      );
    if (
      category === 'skills' ||
      category === 'mcp' ||
      category === 'agents' ||
      (category === 'plugins' && !management)
    ) {
      return (
        <MobileInstalledCapabilities
          key={JSON.stringify([owner, user?.tenantId, category])}
          category={category}
        />
      );
    }
  }
  if (category === 'models') {
    return (
      <CapabilitiesWorkspace embedded={embedded}>
        <Suspense fallback={<ContentState layout="fill" busy title={copy('正在读取目录')} />}>
          <ModelServiceCatalogPage key={JSON.stringify([owner, user?.tenantId])} />
        </Suspense>
      </CapabilitiesWorkspace>
    );
  }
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
  const panelParam = params.get('panel');
  if (
    native &&
    category === 'plugins' &&
    params.has('plugin') &&
    (panelParam === 'skill' || panelParam === 'mcp' || panelParam === 'sharing')
  )
    return (
      <MobileMemberDetail
        key={JSON.stringify([owner, user?.tenantId, location.search])}
        category={panelParam === 'skill' ? 'skills' : 'mcp'}
      />
    );
  const plugin = category === 'plugins' && params.get('plugin');
  const redirect = plugin && catalogPackageRedirect(plugin);
  if (redirect) return <Navigate replace state={location.state} to={redirect} />;
  if (management && category === 'plugins' && params.get('plugin') === modelRoutingManagement.key)
    return <Navigate replace state={location.state} to={modelRoutingManagement.href} />;
  if (management && category === 'plugins' && params.get('plugin'))
    return (
      <Navigate replace state={location.state} to={capabilityHref(params, {}, '/market/plugins')} />
    );
  if (management && category === 'plugins') return <PluginAuthorizationList />;
  if (native && category === 'plugins' && params.has('plugin'))
    return <MobilePluginDetail key={JSON.stringify([owner, user?.tenantId, location.search])} />;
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
