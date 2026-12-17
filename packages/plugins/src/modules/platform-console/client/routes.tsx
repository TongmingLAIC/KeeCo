import { lazy } from 'react';
import { Navigate, type RouteObject } from 'react-router-dom';
import { RequireAnyPermission } from '@keeco/components/advanced/auth/RequireAnyPermission';
import { RequirePermission } from '@keeco/components/advanced/auth/RequirePermission';

export function createPlatformConsoleRoutes() {
  const CenterLayout = lazy(() => import('./shells/CenterLayout'));
  const CenterLandingPage = lazy(() => import('./pages/center/CenterLandingPage'));
  const TenantsPage = lazy(() => import('./pages/center/TenantsPage'));
  const BrandingPage = lazy(() => import('./pages/center/BrandingPage'));
  const LoginHostsPage = lazy(() => import('./pages/center/LoginHostsPage'));
  const InstancesRuntimePage = lazy(() => import('./pages/center/InstancesRuntimePage'));
  const PlatformUsagePage = lazy(() => import('./pages/center/PlatformUsagePage'));
  const ModelSpecsPage = lazy(() => import('./pages/center/ModelSpecsPage'));
  const IdentityAuditPage = lazy(() => import('./pages/shared/IdentityAuditPage'));
  const PlatformSandboxesPage = lazy(() => import('./pages/ops/sandboxes/PlatformSandboxesPage'));

  const pages: RouteObject[] = [
    {
      index: true,
      element: <CenterLandingPage />
    },
    {
      path: 'workspaces',
      element: (
        <RequirePermission perm="tenant.manage">
          <TenantsPage />
        </RequirePermission>
      )
    },
    { path: 'tenants', element: <Navigate to="../workspaces" replace /> },
    {
      path: 'model-specs',
      element: (
        <RequirePermission perm="platform.catalog.manage">
          <ModelSpecsPage />
        </RequirePermission>
      )
    },
    {
      path: 'instances',
      element: (
        <RequirePermission perm="tenant.manage">
          <InstancesRuntimePage />
        </RequirePermission>
      )
    },
    {
      path: 'sandboxes',
      element: (
        <RequirePermission perm="tenant.manage">
          <PlatformSandboxesPage />
        </RequirePermission>
      )
    },
    {
      path: 'usage',
      element: (
        <RequirePermission perm="tenant.manage">
          <PlatformUsagePage />
        </RequirePermission>
      )
    },
    {
      path: 'audit',
      element: (
        <RequirePermission perm="platform.audit.view">
          <IdentityAuditPage />
        </RequirePermission>
      )
    },
    {
      path: 'login-hosts',
      element: (
        <RequirePermission perm="tenant.manage">
          <LoginHostsPage />
        </RequirePermission>
      )
    },
    {
      path: 'branding',
      element: (
        <RequirePermission perm="tenant.manage">
          <BrandingPage />
        </RequirePermission>
      )
    },
    {
      path: 'feishu-app',
      element: <Navigate to="../login-hosts" replace />
    }
  ];
  return {
    paths: ['/platform', '/center'],
    element: (
      <RequireAnyPermission
        perms={['tenant.manage', 'platform.catalog.manage', 'platform.audit.view']}
      >
        <CenterLayout />
      </RequireAnyPermission>
    ),
    pages
  };
}
