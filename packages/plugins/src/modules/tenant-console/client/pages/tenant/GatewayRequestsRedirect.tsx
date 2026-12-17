import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import {
  gatewayTraceSearchParams,
  gatewayTraceStateFromSearch,
  traceDetailPath
} from './gatewayRequestNavigation';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';

/** Legacy `/gateway-requests` deep links → Trace Studio routes. */
export default function GatewayRequestsRedirect() {
  const { tid: tenantId } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const state = gatewayTraceStateFromSearch(searchParams);
  const params = gatewayTraceSearchParams({ filters: state.filters });

  if (state.requestId) {
    return (
      <Navigate
        to={rebaseAdminHref(traceDetailPath(tenantId, state.requestId), pathname)}
        state={{ traceListSearch: params.toString() }}
        replace
      />
    );
  }

  const target = tenantRoute(tenantId, 'traces', Object.fromEntries(params.entries()));
  return <Navigate to={rebaseAdminHref(target, pathname)} replace />;
}
