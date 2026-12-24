import { authSubjectId } from '@keeco/shared/auth/subject';
import { useContext, type ReactNode } from 'react';
import { QueryClientContext, useQuery } from '@tanstack/react-query';
import { Link, useInRouterContext, useLocation } from 'react-router-dom';
import { AuthContext } from '../../shared/auth/AuthContext';
import { apiGet } from '../../shared/api/client';
import type { ExecutionPluginCatalogItemView } from '../../shared/api/types';
import { queryKeys } from '../../shared/hooks/queryKeys';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { useRemoteSession } from './SessionAccess';
import '@keeco/components/advanced/SessionPluginReference.css';
import './pluginLifecycle.css';

/** Current catalog navigation only; the visible name remains the call's saved provider. */
export function toolPluginHref(identity: string, items: ExecutionPluginCatalogItemView[]) {
  const matches = items.filter((item) => item.abilities.some((ability) => ability.id === identity));
  const destinations = new Set(
    matches.map((item) => {
      const product = item.cordisDocument?.product;
      return product?.packageKey && product.sourceNamespace
        ? `/market/plugins?search=${encodeURIComponent(item.name)}`
        : undefined;
    })
  );
  return destinations.size === 1 ? [...destinations][0] : undefined;
}

/** The plugin that ran a call, as a tag: its mark and its name.
 * The mark is the one the session recorded for that plugin, else the shared plugin mark. */
export function ToolPluginLink({
  name,
  identity,
  mark
}: {
  name: string;
  identity: string;
  mark?: ReactNode | undefined;
}) {
  const auth = useContext(AuthContext);
  const client = useContext(QueryClientContext);
  const routed = useInRouterContext();
  const remote = useRemoteSession();
  const tag = (
    <span className="session-plugin-reference sess-plugin-tag sess-plugin-source">
      <span className="session-plugin-reference__mini" aria-hidden>
        {mark ?? <CapabilityCatalogMark category="plugins" size={16} />}
      </span>
      <span>{name}</span>
    </span>
  );
  // A remote session must never resolve its tools against this device's catalog.
  if (
    !client ||
    !routed ||
    remote ||
    identity.startsWith('app.') ||
    auth?.status !== 'authenticated'
  )
    return <span className="sess-tool-provider">{tag}</span>;
  return (
    <CatalogLink
      identity={identity}
      tag={tag}
      subjectId={authSubjectId(auth.user) ?? ''}
      tenantId={auth.user?.tenantId}
    />
  );
}

function CatalogLink({
  identity,
  tag,
  subjectId,
  tenantId
}: {
  identity: string;
  tag: ReactNode;
  subjectId: string;
  tenantId: string | undefined;
}) {
  const location = useLocation();
  const catalog = useQuery({
    queryKey: [...queryKeys.sessionPluginCatalog.current, subjectId, tenantId],
    enabled: !!subjectId,
    queryFn: ({ signal }) =>
      apiGet<{ items: ExecutionPluginCatalogItemView[] }>('/api/v1/session-plugins', { signal }),
    staleTime: 60_000
  });
  const href = catalog.isError ? undefined : toolPluginHref(identity, catalog.data?.items ?? []);
  return href ? (
    <Link className="sess-tool-provider" to={href} state={marketDetailOrigin(location)}>
      {tag}
    </Link>
  ) : (
    <span className="sess-tool-provider">{tag}</span>
  );
}
