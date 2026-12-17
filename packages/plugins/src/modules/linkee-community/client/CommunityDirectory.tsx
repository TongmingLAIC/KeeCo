import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import type { ReactNode } from 'react';
import {
  CapabilityList,
  CapabilityListItem,
  CapabilityListSkeleton
} from '@keeco/components/advanced/market/CapabilityList';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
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
import { hubNames, useCommunityConnection, useCommunityTime, type HubKind } from './connection';
type CommunityPlugin = {
  id: string;
  name: string;
  summary: string;
  tags: string[];
  version: string | null;
  detailUrl: string;
};

type CommunityDirectoryData = { configured: boolean; plugins: CommunityPlugin[] };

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
  const query = useQuery({
    queryKey: [
      'community-plugin-directory',
      authSubjectId(user),
      user?.tenantId,
      account?.id,
      locale,
      category,
      search.trim()
    ],
    queryFn: ({ signal }) =>
      apiGet<CommunityDirectoryData>('/api/v1/plugins/markets/community', {
        signal,
        query: { locale, category, q: search.trim() }
      }),
    enabled: canBrowse,
    retry: false
  });
  const tags = new Set(
    query.data?.plugins.flatMap((row) => row.tags.filter((tag) => !isProductTagLabel(tag)))
  );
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
  query: UseQueryResult<CommunityDirectoryData>;
  group: string | null;
  search: string;
  clear: () => void;
}) {
  if (query.isError)
    return <LoadFailure title={copy('无法读取社区目录')} onRetry={query.refetch} />;
  if (!query.data) return <CapabilityListSkeleton heading label={copy('正在读取目录')} />;
  if (!query.data.configured) return <ContentState title={copy('尚未配置灵玑社区来源')} />;
  const term = search.trim().toLocaleLowerCase();
  const rows = query.data.plugins.filter((row) => !group || row.tags.includes(group));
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
      <p className="plugin-directory-count">
        {copy(category === 'plugins' ? '共 {{count}} 个插件' : '共 {{count}} 项', {
          count: rows.length
        })}
      </p>
    </div>
  );
}
