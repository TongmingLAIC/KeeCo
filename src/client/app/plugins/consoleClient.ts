import { contributionEntries } from '@keeco/shared/pluginUI/discovery';
import { pluginClientModuleSchema, type PluginClientModule } from '@keeco/contracts';
import type { ReactElement } from 'react';
import type { RouteObject } from 'react-router-dom';
import { consoleMounts } from './consoleMounts';
import { ClientModuleLoader } from './clientModules';

export interface ConsoleClient {
  createRoutes(): { paths: string[]; element: ReactElement; pages: RouteObject[] };
  dispose(): void;
}

// The management session supplies this descriptor. Never grant these imports by module ID in the general plugin loader.
// Separate namespace entries let ordinary routes load just the controls and hooks they use.
const sdk: Record<string, () => Promise<unknown>> = {
  '@keeco/components': () => import('@keeco/components'),
  '@keeco/components/advanced': () => import('@keeco/components/advanced'),
  '@keeco/components/advanced/AssetLocalizationFields': () =>
    import('@keeco/components/advanced/AssetLocalizationFields'),
  '@keeco/components/advanced/BrandingAssetCropUpload': () =>
    import('@keeco/components/advanced/BrandingAssetCropUpload'),
  '@keeco/components/advanced/ChartCanvas': () => import('@keeco/components/advanced/ChartCanvas'),
  '@keeco/components/advanced/DataProDetail': () =>
    import('@keeco/components/advanced/DataProDetail'),
  '@keeco/components/advanced/DataTable': () => import('@keeco/components/advanced/DataTable'),
  '@keeco/components/advanced/DetailLayout': () =>
    import('@keeco/components/advanced/DetailLayout'),
  '@keeco/components/advanced/EditorTabStrip': () =>
    import('@keeco/components/advanced/EditorTabStrip'),
  '@keeco/components/advanced/GatewayKeys': () => import('@keeco/components/advanced/GatewayKeys'),
  '@keeco/components/advanced/LocalizedTextInput': () =>
    import('@keeco/components/advanced/LocalizedTextInput'),
  '@keeco/components/advanced/ManagementList': () =>
    import('@keeco/components/advanced/ManagementList'),
  '@keeco/components/advanced/ManagementShellButton': () =>
    import('@keeco/components/advanced/ManagementShellButton'),
  '@keeco/components/advanced/MetricCard': () => import('@keeco/components/advanced/MetricCard'),
  '@keeco/components/advanced/OverlayForms': () =>
    import('@keeco/components/advanced/OverlayForms'),
  '@keeco/components/advanced/PageSkeletons': () =>
    import('@keeco/components/advanced/PageSkeletons'),
  '@keeco/components/advanced/PluginSurface': () =>
    import('@keeco/components/advanced/PluginSurface'),
  '@keeco/components/advanced/ProControls': () => import('@keeco/components/advanced/ProControls'),
  '@keeco/components/advanced/ProPageContainer': () =>
    import('@keeco/components/advanced/ProPageContainer'),
  '@keeco/components/advanced/ProviderConnectionFields': () =>
    import('@keeco/components/advanced/ProviderConnectionFields'),
  '@keeco/components/advanced/ProviderModelDialog': () =>
    import('@keeco/components/advanced/ProviderModelDialog'),
  '@keeco/components/advanced/SidebarNavigation': () =>
    import('@keeco/components/advanced/SidebarNavigation'),
  '@keeco/components/advanced/UsageInsightBoard': () =>
    import('@keeco/components/advanced/UsageInsightBoard'),
  '@keeco/components/advanced/UsageInsightExport': () =>
    import('@keeco/components/advanced/UsageInsightExport'),
  '@keeco/components/advanced/auth/ExternalRedirect': () =>
    import('@keeco/components/advanced/auth/ExternalRedirect'),
  '@keeco/components/advanced/auth/RequireAnyPermission': () =>
    import('@keeco/components/advanced/auth/RequireAnyPermission'),
  '@keeco/components/advanced/auth/RequirePermission': () =>
    import('@keeco/components/advanced/auth/RequirePermission'),
  '@keeco/components/advanced/usageInsightExportBuilders': () =>
    import('@keeco/components/advanced/usageInsightExportBuilders'),
  '@keeco/components/basic': () => import('./consoleBasic'),
  '@keeco/components/basic/ApplicationGlyph': () =>
    import('@keeco/components/basic/ApplicationGlyph'),
  '@keeco/components/basic/BrandLogoAvatar': () =>
    import('@keeco/components/basic/BrandLogoAvatar'),
  '@keeco/components/basic/ConfirmActionButton': () =>
    import('@keeco/components/basic/ConfirmActionButton'),
  '@keeco/components/basic/ContentLoadingBoundary': () =>
    import('@keeco/components/basic/ContentLoadingBoundary'),
  '@keeco/components/basic/ContentState': () => import('@keeco/components/basic/ContentState'),
  '@keeco/components/basic/Controls': () => import('@keeco/components/basic/Controls'),
  '@keeco/components/basic/GlobalTags': () => import('@keeco/components/basic/GlobalTags'),
  '@keeco/components/basic/LoadFailure': () => import('@keeco/components/basic/LoadFailure'),
  '@keeco/components/basic/QueryState': () => import('@keeco/components/basic/QueryState'),
  '@keeco/components/basic/SpecialFields': () => import('@keeco/components/basic/SpecialFields'),
  '@keeco/components/basic/StatusNotice': () => import('@keeco/components/basic/StatusNotice'),
  '@keeco/components/basic/UnifiedSearchInput': () =>
    import('@keeco/components/basic/UnifiedSearchInput'),
  '@keeco/components/basic/ViewTabs': () => import('@keeco/components/basic/ViewTabs'),
  '@keeco/components/basic/copyText': () => import('@keeco/components/basic/copyText'),
  '@keeco/shared/api': () => import('@keeco/shared/api'),
  '@keeco/shared/api/client': () => import('@keeco/shared/api/client'),
  '@keeco/shared/api/enterpriseCreatorReviews': () =>
    import('@keeco/shared/api/enterpriseCreatorReviews'),
  '@keeco/shared/api/errors': () => import('@keeco/shared/api/errors'),
  '@keeco/shared/api/idempotency': () => import('@keeco/shared/api/idempotency'),
  '@keeco/shared/api/interactions': () => import('@keeco/shared/api/interactions'),
  '@keeco/shared/api/runtimePlugins': () => import('@keeco/shared/api/runtimePlugins'),
  '@keeco/shared/api/serviceAvailability': () => import('@keeco/shared/api/serviceAvailability'),
  '@keeco/shared/api/tenantScope': () => import('@keeco/shared/api/tenantScope'),
  '@keeco/shared/assetLocalization': () => import('@keeco/shared/assetLocalization'),
  '@keeco/shared/auth': () => import('@keeco/shared/auth'),
  '@keeco/shared/auth/AuthContext': () => import('@keeco/shared/auth/AuthContext'),
  '@keeco/shared/auth/ManagementScopeContext': () =>
    import('@keeco/shared/auth/ManagementScopeContext'),
  '@keeco/shared/auth/authChallengeContext': () =>
    import('@keeco/shared/auth/authChallengeContext'),
  '@keeco/shared/auth/managementDrafts': () => import('@keeco/shared/auth/managementDrafts'),
  '@keeco/shared/auth/rbac': () => import('@keeco/shared/auth/rbac'),
  '@keeco/shared/auth/subject': () => import('@keeco/shared/auth/subject'),
  '@keeco/shared/auth/useManagementScopes': () => import('@keeco/shared/auth/useManagementScopes'),
  '@keeco/shared/brandLogos': () => import('@keeco/shared/brandLogos'),
  '@keeco/shared/branding': () => import('@keeco/shared/branding'),
  '@keeco/shared/catalogPresentation': () => import('@keeco/shared/catalogPresentation'),
  '@keeco/shared/domain': () => import('@keeco/shared/domain'),
  '@keeco/shared/domain/protocolRouteGraph': () =>
    import('@keeco/shared/domain/protocolRouteGraph'),
  '@keeco/shared/format': () => import('@keeco/shared/format'),
  '@keeco/shared/gatewayTraceFailure': () => import('@keeco/shared/gatewayTraceFailure'),
  '@keeco/shared/hooks': () => import('./consoleHooks'),
  '@keeco/shared/hooks/modelServices': () => import('@keeco/shared/hooks/modelServices'),
  '@keeco/shared/hooks/platformServiceMonitor': () =>
    import('@keeco/shared/hooks/platformServiceMonitor'),
  '@keeco/shared/hooks/queryKeys': () => import('@keeco/shared/hooks/queryKeys'),
  '@keeco/shared/hooks/querySupport': () => import('@keeco/shared/hooks/querySupport'),
  '@keeco/shared/hooks/useCommunityModelHub': () =>
    import('@keeco/shared/hooks/useCommunityModelHub'),
  '@keeco/shared/hooks/useMobileForm': () => import('@keeco/shared/hooks/useMobileForm'),
  '@keeco/shared/host/useHostFeature': () => import('@keeco/shared/host/useHostFeature'),
  '@keeco/shared/i18n': () => import('@keeco/shared/i18n'),
  '@keeco/shared/icons/CapabilityCatalogMark': () =>
    import('@keeco/shared/icons/CapabilityCatalogMark'),
  '@keeco/shared/icons/NavigationIcon': () => import('@keeco/shared/icons/NavigationIcon'),
  '@keeco/shared/icons/SpectrumIcon': () => import('@keeco/shared/icons/SpectrumIcon'),
  '@keeco/shared/importDiagnostics': () => import('@keeco/shared/importDiagnostics'),
  '@keeco/shared/interfaceCopy': () => import('@keeco/shared/interfaceCopy'),
  '@keeco/shared/interfaceLocale': () => import('@keeco/shared/interfaceLocale'),
  '@keeco/shared/menu/consoleNavigation': () => import('@keeco/shared/menu/consoleNavigation'),
  '@keeco/shared/menu/consoleRoutes': () => import('@keeco/shared/menu/consoleRoutes'),
  '@keeco/shared/modelConfiguration': () => import('@keeco/shared/modelConfiguration'),
  '@keeco/shared/modelPricing': () => import('@keeco/shared/modelPricing'),
  '@keeco/shared/modelReadiness': () => import('@keeco/shared/modelReadiness'),
  '@keeco/shared/modelServicePresentation': () => import('@keeco/shared/modelServicePresentation'),
  '@keeco/shared/pluginUI/agentAuthoring': () => import('@keeco/shared/pluginUI/agentAuthoring'),
  '@keeco/shared/pluginUI/agentDebug': () => import('@keeco/shared/pluginUI/agentDebug'),
  '@keeco/shared/pluginUI/agentGrants': () => import('@keeco/shared/pluginUI/agentGrants'),
  '@keeco/shared/pluginUI/agentWorkbench': () => import('@keeco/shared/pluginUI/agentWorkbench'),
  '@keeco/shared/pluginUI/communityReview': () => import('@keeco/shared/pluginUI/communityReview'),
  '@keeco/shared/pluginUI/integrationPermissions': () =>
    import('@keeco/shared/pluginUI/integrationPermissions'),
  '@keeco/shared/pluginUI/optionalSurface': () => import('@keeco/shared/pluginUI/optionalSurface'),
  '@keeco/shared/pluginUI/skillEditors': () => import('@keeco/shared/pluginUI/skillEditors'),
  '@keeco/shared/pluginUI/skillInventory': () => import('@keeco/shared/pluginUI/skillInventory'),
  '@keeco/shared/pluginUI/speechAdmin': () => import('@keeco/shared/pluginUI/speechAdmin'),
  '@keeco/shared/pluginUI/workflowActivity': () =>
    import('@keeco/shared/pluginUI/workflowActivity'),
  '@keeco/shared/pluginUI/workflowLibrary': () => import('@keeco/shared/pluginUI/workflowLibrary'),
  '@keeco/shared/pluginUI/workflowRuns': () => import('@keeco/shared/pluginUI/workflowRuns'),
  '@keeco/shared/pluginUI/workspaceConnections': () =>
    import('@keeco/shared/pluginUI/workspaceConnections'),
  '@keeco/shared/videoJobFailure': () => import('@keeco/shared/videoJobFailure'),
  '@keeco/shared/theme': () => import('@keeco/shared/theme'),
  '@tanstack/react-query': () => import('@tanstack/react-query'),
  react: () => import('react'),
  'react-dom': () => import('react-dom'),
  'react-i18next': () => import('react-i18next'),
  'react-router-dom': () => import('react-router-dom'),
  'react/jsx-runtime': () => import('react/jsx-runtime')
};

for (const [path, load] of Object.entries(
  import.meta.glob('../../../../packages/plugins/src/modules/**/client/capabilities/console.*.ts')
)) {
  const name = '@keeco/capabilities/' + path.slice(path.lastIndexOf('/') + 1, -3);
  if (Object.hasOwn(sdk, name)) throw new Error('Duplicate console capability: ' + name);
  sdk[name] = load;
}

for (const { owner, value } of contributionEntries<typeof sdk>(
  'console.imports',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/console.imports.ts',
    { eager: true, import: 'default' }
  )
)) {
  for (const [name, load] of Object.entries(value)) {
    const prefix = '@keeco/plugins/' + owner + '/client';
    if (
      (name !== prefix && !name.startsWith(prefix + '/')) ||
      name.split('/').includes('..') ||
      Object.hasOwn(sdk, name) ||
      typeof load !== 'function'
    )
      throw new Error('Invalid console import: ' + name);
    sdk[name] = load;
  }
}
export async function loadConsoleClient(
  descriptor: PluginClientModule,
  signal: AbortSignal
): Promise<ConsoleClient> {
  signal.throwIfAborted();
  const manifest = pluginClientModuleSchema.parse(descriptor);
  const [asset] = manifest.assets;
  const path = `/api/v1/plugins/client-assets/consoles/${manifest.installationId}/${encodeURIComponent(manifest.generation)}/client.js`;
  if (
    !consoleMounts.some((mount) => mount.packageKey === manifest.moduleId) ||
    manifest.format !== 'keeco-client-v1' ||
    manifest.entry !== 'client.js' ||
    manifest.members ||
    manifest.dependencies.length ||
    manifest.assets.length !== 1 ||
    asset.kind !== 'script' ||
    asset.path !== manifest.entry ||
    new URL(asset.url, document.baseURI).pathname !== path ||
    manifest.external.some((name) => !Object.hasOwn(sdk, name))
  )
    throw new Error('Invalid management client manifest');

  const imports = await Promise.all(
    manifest.external.map(async (name) => [name, await sdk[name]()] as const)
  );
  signal.throwIfAborted();
  const loader = new ClientModuleLoader(document, Object.fromEntries(imports));
  const dispose = () => {
    signal.removeEventListener('abort', dispose);
    loader.dispose();
  };
  try {
    const loaded = await loader.load(manifest, signal);
    signal.throwIfAborted();
    const { createRoutes } = (loaded.exports ?? {}) as Partial<ConsoleClient>;
    if (typeof createRoutes !== 'function') throw new Error('Missing management client routes');
    signal.addEventListener('abort', dispose, { once: true });
    return { createRoutes, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
