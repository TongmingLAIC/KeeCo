import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import {
  CapabilityList,
  CapabilityListItem,
  CapabilityListSkeleton
} from '@keeco/components/advanced/market/CapabilityList';
import {
  keepPreviousData,
  useInfiniteQuery,
  type InfiniteData,
  type UseInfiniteQueryResult
} from '@tanstack/react-query';
import { ExternalLink, Bot } from 'lucide-react';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { Button, ContentState, GlobalTagList } from '@keeco/components/basic';
import { isProductTagLabel } from '@keeco/components/basic/ProductTags';
import { canAccessCommunityMarkets } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { CommunityAccount } from './CommunityAccount';
import {
  communityDirectoryPageSize,
  communityDirectoryPath,
  communityDirectoryQueryKey,
  communityDirectoryStaleMs,
  hubNames,
  useCommunityConnection,
  useCommunityTime,
  type CommunityDirectoryPage,
  type HubKind
} from './connection';
type CommunityPlugin = CommunityDirectoryPage['plugins'][number];

type CommunityDirectoryData = CommunityDirectoryPage;

/**
 * Search-as-you-type re-keys this query per keystroke; the term joins the key
 * only after the input pauses so the hub chain is not re-fetched per character.
 */
function useDebouncedTerm(term: string) {
  const [debounced, setDebounced] = useState(term);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(term), 300);
    return () => window.clearTimeout(timer);
  }, [term]);
  return debounced;
}

export function CommunityPluginDirectory({
  category,
  search,
  group,
  renderFilters,
  clear
}: {
  group: string | null;
  renderFilters?(options: { value: string; label: string }[]): ReactNode;
  category: HubKind;
  search: string;
  clear: () => void;
}) {
  const { user } = useAuth();
  const connection = useCommunityConnection();
  const now = useCommunityTime();
  const account = connection.data?.enabled ? connection.data.account : null;
  const canBrowse = !connection.isError && canAccessCommunityMarkets(connection.data, now);
  const locale = useInterfaceLanguage().startsWith('en') ? 'en' : 'zh-CN';
  const term = useDebouncedTerm(search.trim());
  const query = useInfiniteQuery({
    queryKey: communityDirectoryQueryKey({
      subjectId: authSubjectId(user),
      tenantId: user?.tenantId,
      accountId: account?.id,
      locale,
      category,
      term
    }),
    queryFn: ({ signal, pageParam }) =>
      apiGet<CommunityDirectoryData>(communityDirectoryPath, {
        signal,
        query: {
          locale,
          category,
          ...(term ? { q: term } : {}),
          limit: communityDirectoryPageSize,
          offset: pageParam
        }
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      const total = lastPage.total ?? lastPage.plugins.length;
      const loaded = allPages.reduce((count, page) => count + page.plugins.length, 0);
      return loaded < total ? loaded : undefined;
    },
    enabled: canBrowse,
    retry: false,
    staleTime: communityDirectoryStaleMs,
    placeholderData: keepPreviousData
  });
  const plugins = query.data?.pages.flatMap((page) => page.plugins) ?? [];
  const tags = new Set(plugins.flatMap((row) => row.tags.filter((tag) => !isProductTagLabel(tag))));
  if (group && search.trim() && !isProductTagLabel(group)) tags.add(group);
  return (
    <>
      {canBrowse && renderFilters?.([...tags].map((tag) => ({ value: tag, label: tag })))}
      {connection.isError ? (
        <LoadFailure title={copy('无法读取社区授权状态')} onRetry={connection.refetch} />
      ) : (
        connection.data?.enabled && (
          <CommunityAccount
            key={JSON.stringify([
              category,
              authSubjectId(user),
              user?.tenantId,
              connection.data.settingsUrl,
              connection.data.account?.id
            ])}
            category={category}
            status={connection.data}
            reload={() => connection.refetch()}
          />
        )
      )}
      {canBrowse ? (
        <DirectoryRows
          category={category}
          query={query}
          group={group}
          search={search}
          clear={clear}
        />
      ) : (
        // The CommunityAccount strip above already offers the account action
        // for this state, so the empty state itself carries none.
        !connection.isError && <ContentState title={copy('请先在插件中心启用灵玑社区。')} />
      )}
    </>
  );
}
function DirectoryRows({
  category,
  query,
  group,
  search,
  clear
}: {
  category: HubKind;
  query: UseInfiniteQueryResult<InfiniteData<CommunityDirectoryData>, Error>;
  group: string | null;
  search: string;
  clear: () => void;
}) {
  if (query.isError)
    return <LoadFailure title={copy('无法读取社区目录')} onRetry={query.refetch} />;
  if (!query.data) return <CapabilityListSkeleton heading label={copy('正在读取目录')} />;
  if (!query.data.pages[0]?.configured)
    return <ContentState title={copy('尚未配置灵玑社区来源')} />;
  const plugins = query.data.pages.flatMap((page) => page.plugins);
  const total = query.data.pages[0]?.total ?? plugins.length;
  const term = search.trim().toLocaleLowerCase();
  const rows = plugins.filter((row) => !group || row.tags.includes(group));
  if (!rows.length)
    return (
      <ContentState
        title={copy(
          term || group
            ? category === 'plugins'
              ? '没有匹配的插件'
              : '没有匹配的结果'
            : '此分类暂无可用内容'
        )}
        actions={term || group ? <Button onClick={clear}>{copy('清除筛选')}</Button> : undefined}
      />
    );
  // The public Plugin Hub does not declare KeeCo host identities or session-command components.
  return (
    <div className="application-catalog-groups" aria-label={copy('灵玑社区')}>
      <CapabilityList title={copy(hubNames[category])}>
        {rows.map((p) => {
          const tags = p.tags.filter((t) => !isProductTagLabel(t));
          return (
            <CapabilityListItem
              key={p.id}
              name={p.name}
              description={p.summary}
              icon={
                category === 'agents' ? (
                  <Bot size={32} aria-hidden />
                ) : (
                  <CapabilityCatalogMark category={category} />
                )
              }
              status={<ExternalLink size={14} aria-label={copy('在社区查看')} />}
              link={{ to: p.detailUrl, target: '_blank', rel: 'noopener noreferrer' }}
              meta={tags.length > 0 && <GlobalTagList labels={tags.slice(0, 2)} size="small" />}
            />
          );
        })}
      </CapabilityList>
      {query.hasNextPage && (
        <p className="plugin-directory-more">
          <Button onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
            {query.isFetchingNextPage ? copy('正在加载') : copy('加载更多')}
          </Button>
        </p>
      )}
      <p className="plugin-directory-count">
        {copy(category === 'plugins' ? '共 {{count}} 个插件' : '共 {{count}} 项', {
          count: total
        })}
      </p>
    </div>
  );
}
