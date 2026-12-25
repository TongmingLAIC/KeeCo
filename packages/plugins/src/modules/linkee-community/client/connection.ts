import { useCallback, useEffect, useState } from 'react';
import {
  canAccessCommunityMarkets,
  type LinkeeCommunityStatus as CommunityStatus
} from '@keeco/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

export const hubNames = {
  plugins: '灵玑 PluginHub',
  agents: '灵玑 AgentHub',
  skills: '灵玑 SkillHub',
  mcp: '灵玑社区'
} as const;
export type HubKind = keyof typeof hubNames;
export type Connection = CommunityStatus | { enabled: false };
export const communityPath = '/api/v1/linkee-community';
export const communityDirectoryPath = '/api/v1/plugins/markets/community';
export const communityFacetsPath = '/api/v1/plugins/markets/community/facets';
export const communityDirectoryPageSize = 50;
export const communityDirectoryStaleMs = 120_000;
export function communityDirectoryQueryKey(parts: {
  subjectId: string | undefined;
  tenantId: string | undefined;
  accountId: string | undefined;
  locale: string;
  category: HubKind;
  term: string;
  sort?: string;
  tags?: string[];
  publishers?: string[];
  system?: string;
  clientType?: string;
  contributor?: string;
}) {
  // Non-default conditions join the key so any filter change restarts paging at
  // page one; defaults stay out so the prefetch entry keeps warming the plain view.
  const key: unknown[] = [
    'community-plugin-directory',
    parts.subjectId,
    parts.tenantId,
    parts.accountId,
    parts.locale,
    parts.category,
    parts.term
  ];
  if (parts.sort && parts.sort !== 'default') key.push(parts.sort);
  if (parts.tags?.length) key.push(['tags', ...[...parts.tags].sort()]);
  if (parts.publishers?.length) key.push(['publishers', ...[...parts.publishers].sort()]);
  if (parts.system) key.push(['system', parts.system]);
  if (parts.clientType) key.push(['clientType', parts.clientType]);
  if (parts.contributor) key.push(['contributor', parts.contributor]);
  return key;
}
export type CommunityDirectoryFacetEntry = {
  value: string;
  count: number;
  label?: string;
  image?: string | null;
  heat?: number | null;
};
export type CommunityDirectoryFacets = {
  platforms?: CommunityDirectoryFacetEntry[] | null;
  publishers?: CommunityDirectoryFacetEntry[] | null;
  tags?: CommunityDirectoryFacetEntry[] | null;
};
export type CommunityDirectoryRow = {
  id: string;
  name: string;
  summary: string;
  tags: string[];
  version: string | null;
  detailUrl: string;
  iconUrl?: string | null;
  heat?: number | null;
  latestVersion?: string;
  publisher: {
    label: string;
    logoUrl?: string | null;
    kind: 'official' | 'team' | 'individual' | 'catalog';
  } | null;
  sourceOrgName?: string;
  sourceOrgKind?: string;
};
export type CommunityDirectoryPage = {
  configured: boolean;
  plugins: CommunityDirectoryRow[];
  total?: number;
};
/**
 * Warms the connection and first directory page while the pointer rests on the
 * market entry, so the market main tab opens onto cached content. The
 * connection gate runs first: an unlinked account has no directory to fetch.
 */
export function useCommunityMarketPrefetch() {
  const { user } = useAuth();
  const client = useQueryClient();
  const locale = useInterfaceLanguage().startsWith('en') ? 'en' : 'zh-CN';
  return useCallback(() => {
    if (!user || user.unavailableFeatures?.includes('communityConnection')) return;
    const subjectId = authSubjectId(user);
    // The market view reads the connection in "use" mode, so the warm-up must land in that
    // query cache entry for the main tab to open onto cached content.
    const key = ['linkee-community', subjectId, user.tenantId, 'use'];
    const cached = client.getQueryData<Connection>(key);
    if (cached && !canAccessCommunityMarkets(cached)) return;
    void client
      .fetchQuery({
        queryKey: key,
        queryFn: ({ signal }) =>
          apiGet<Connection>(communityPath, { signal, query: { mode: 'use' } }),
        staleTime: 30_000
      })
      .then((status) => {
        if (!canAccessCommunityMarkets(status)) return;
        return client.ensureQueryData({
          queryKey: communityDirectoryQueryKey({
            subjectId,
            tenantId: user.tenantId,
            accountId: status.enabled ? status.account?.id : undefined,
            locale,
            category: 'plugins',
            term: ''
          }),
          queryFn: ({ signal }) =>
            apiGet<CommunityDirectoryPage>(communityDirectoryPath, {
              signal,
              query: { locale, category: 'plugins', limit: communityDirectoryPageSize, offset: 0 }
            }),
          staleTime: communityDirectoryStaleMs
        });
      })
      .catch(() => undefined);
  }, [client, user, locale]);
}
/**
 * Both modes follow a pending authorization every 3s until the community
 * approves it or the request lapses; only the use mode keeps the periodic
 * identity re-verification afterwards.
 */
export function communityPollInterval(status: Connection | undefined, mode: 'installed' | 'use') {
  if (!status?.enabled) return false;
  const pending = status.authorizationRequest;
  if (pending) return Date.parse(pending.expiresAt) > Date.now() ? 3000 : false;
  if (mode !== 'use') return false;
  return status.account && status.authorization?.state === 'verified' ? 60000 : false;
}

export function useCommunityConnection(enabled = true, mode: 'installed' | 'use' = 'use') {
  const { user } = useAuth();
  return useQuery<Connection>({
    queryKey: ['linkee-community', authSubjectId(user), user?.tenantId, mode],
    enabled: !!user && enabled && !user.unavailableFeatures?.includes('communityConnection'),
    retry: false,
    refetchOnWindowFocus: (query) => mode === 'use' && !query.state.error,
    refetchOnReconnect: (query) => mode === 'use' && !query.state.error,
    refetchInterval: ({ state }) => (state.error ? false : communityPollInterval(state.data, mode)),
    queryFn: ({ signal }) => apiGet<Connection>(communityPath, { signal, query: { mode } })
  });
}

export function useCommunityTime() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export function connectionPhase(status: CommunityStatus, now: number) {
  if (status.reconnectRequired) return 'reconnect';
  if (!status.account) return 'unpaired';
  if (status.expiresAt && Date.parse(status.expiresAt) <= now) return 'expired';
  if (status.authorization?.state !== 'verified') return 'unavailable';
  const { canPublish, scopes } = status.authorization;
  const hasPostingScope =
    scopes.includes('skills:publish') || scopes.includes('capabilities:submit');
  return hasPostingScope && !canPublish ? 'profile' : 'active';
}

export function canContribute(status: CommunityStatus, category: HubKind, now: number) {
  return (
    category !== 'mcp' &&
    connectionPhase(status, now) === 'active' &&
    status.authorization.state === 'verified' &&
    status.authorization.scopes.includes(
      category === 'skills' ? 'skills:publish' : 'capabilities:submit'
    )
  );
}
