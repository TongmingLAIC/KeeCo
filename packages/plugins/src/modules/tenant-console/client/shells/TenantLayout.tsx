import { useContext, useLayoutEffect, useMemo, useEffect } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { beginActiveTenantScope, clearTenantScopedCache } from '@keeco/shared/api';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import { createReadCache, refetchFailedReadsOnRecovery } from '@keeco/shared/hooks/querySupport';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { organizationPages } from '../applications';
import { buildTenantNavigation } from '../navigation';
import { resolveAdminActiveKey } from '@keeco/shared/menu/consoleNavigation';
import { AdminConsoleLayout } from '@keeco/plugins/console-ui/client/shells/AdminConsoleLayout';
import '../pages/tenant/EndpointsPage.css';
import '../pages/tenant/AgentGovernancePages.css';
import './EnterpriseConsole.css';
import { useAdminPageTitle, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';

export default function TenantLayout() {
  const kind = useContext(ManagementScopeContext)?.kind;
  const workspace = kind === 'personal' || kind === 'team';
  const detailTitle = useAdminPageTitle();
  const { tid: routeTenantId } = useAdminRouteQuery();
  const location = useLocation();
  const { logout, user } = useAuth();
  const tenantId = routeTenantId || user?.tenantId || '';
  const qc = useQueryClient();
  const account = authSubjectId(user);
  // The same authoring hooks also serve personal pages. Cached enterprise data
  // must be usable only inside this account's verified management scope.
  const workspaceQueries = useMemo(
    () =>
      new QueryClient({ queryCache: createReadCache(), defaultOptions: qc.getDefaultOptions() }),
    [qc, tenantId, account]
  );
  useEffect(() => {
    const release = refetchFailedReadsOnRecovery(workspaceQueries);
    return () => {
      release();
      workspaceQueries.clear();
    };
  }, [workspaceQueries]);

  useLayoutEffect(() => {
    const scope = beginActiveTenantScope(tenantId);
    if (scope.changed) {
      // Purge the previous tenant's cached rows so they can't flash into the
      // new tenant's pages during the staleTime window (multi-tenant isolation).
      clearTenantScopedCache(qc);
    }
    return scope.release;
  }, [qc, tenantId]);

  const navigation = buildTenantNavigation(tenantId);
  if (
    workspace &&
    organizationPages.has(resolveAdminActiveKey(location.pathname, navigation, 'overview'))
  )
    return <Navigate replace to="/forbidden" />;
  const items = navigation.filter(
    (item) =>
      !(workspace && organizationPages.has(item.key)) &&
      (!item.requiredAnyPermissions ||
        item.requiredAnyPermissions.some((permission) =>
          hasPermission(user?.roles ?? [], permission)
        ))
  );
  const activeKey = resolveAdminActiveKey(location.pathname, items, 'overview');
  return (
    <AdminConsoleLayout
      surface="admin"
      activeKey={activeKey}
      items={items}
      rootLabel={workspace ? '空间管理' : '企业管理'}
      ariaLabel="控制台导航"
      pageLabel="控制台"
      detailTitle={detailTitle}
      excludedGroups={['platform-settings']}
      account={{
        user,
        onLogout: logout
      }}
    >
      <QueryClientProvider client={workspaceQueries}>
        <Outlet />
      </QueryClientProvider>
    </AdminConsoleLayout>
  );
}
