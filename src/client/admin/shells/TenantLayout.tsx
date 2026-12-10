import { useLayoutEffect, useMemo, useEffect } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { beginActiveTenantScope, clearTenantScopedCache } from '@keeco/shared/api';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import { refetchFailedReadsOnRecovery } from '@keeco/shared/hooks/querySupport';
import { buildTenantNavigation, resolveAdminActiveKey } from '../navigation';
import { AdminConsoleLayout } from './AdminConsoleLayout';
import { useAdminPageTitle, useAdminRouteQuery } from '../routing';

export default function TenantLayout() {
  const detailTitle = useAdminPageTitle();
  const { tid: routeTenantId } = useAdminRouteQuery();
  const location = useLocation();
  const { logout, user } = useAuth();
  const tenantId = routeTenantId || user?.tenantId || '';
  const qc = useQueryClient();
  const account = user?.accountId || user?.id;
  // The same authoring hooks also serve personal pages. Cached enterprise data
  // must be usable only inside this account's verified management scope.
  const workspaceQueries = useMemo(
    () => new QueryClient({ defaultOptions: qc.getDefaultOptions() }),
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

  const items = buildTenantNavigation(tenantId).filter(
    (item) =>
      !item.requiredAnyPermissions ||
      item.requiredAnyPermissions.some((permission) => hasPermission(user?.roles ?? [], permission))
  );
  const activeKey = resolveAdminActiveKey(location.pathname, items, 'overview');
  return (
    <AdminConsoleLayout
      surface="admin"
      activeKey={activeKey}
      items={items}
      rootLabel="控制台"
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
