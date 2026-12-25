import { skillInstallation } from '@keeco/shared/pluginUI/skillInstallation';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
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
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseQueryResult
} from '@tanstack/react-query';
import { BadgeCheck, Bot, Ellipsis, ExternalLink, Flame, SlidersHorizontal } from 'lucide-react';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { ResourceIconImage } from '@keeco/shared/icons/ResourceIconImage';
import {
  Button,
  Checkbox,
  ConfirmActionButton,
  ContentState,
  StatusNotice,
  Dropdown,
  GlobalTagList,
  IconButton,
  Popover,
  Radio,
  Select,
  Tag
} from '@keeco/components/basic';
import { isProductTagLabel } from '@keeco/components/basic/ProductTags';
import { canAccessCommunityMarkets } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { hostNavigate } from '@keeco/shared/pluginUI/hostNavigate';
import { useNavigate } from 'react-router-dom';
import { installedSkillCatalogKey, queryKeys } from '@keeco/shared/hooks/queryKeys';

import { CommunityAccount } from './CommunityAccount';
import './community.css';
import {
  communityDirectoryPageSize,
  communityDirectoryPath,
  communityDirectoryQueryKey,
  communityDirectoryStaleMs,
  communityFacetsPath,
  hubNames,
  useCommunityConnection,
  useCommunityTime,
  type CommunityDirectoryFacets,
  type CommunityDirectoryPage,
  type CommunityDirectoryRow,
  type HubKind
} from './connection';

type CommunityDirectoryData = CommunityDirectoryPage;
type FacetsQuery = UseQueryResult<CommunityDirectoryFacets, Error>;
type CommunitySort = 'default' | 'updated' | 'heat';
type SingleFilter = '' | 'linux' | 'windows' | 'macos' | 'android' | 'ios';
type ClientFilter = '' | 'desktop' | 'web' | 'mobile';
type ContributorFilter = '' | 'team' | 'individual';
type DirectoryFilters = {
  tags: string[];
  publishers: string[];
  system: SingleFilter;
  clientType: ClientFilter;
  contributor: ContributorFilter;
};
const emptyFilters: DirectoryFilters = {
  tags: [],
  publishers: [],
  system: '',
  clientType: '',
  contributor: ''
};

const systemOptions = ['linux', 'windows', 'macos', 'android', 'ios'] as const;
const clientTypeOptions = [
  { value: 'desktop', label: copy('桌面端') },
  { value: 'web', label: copy('网页端') },
  { value: 'mobile', label: copy('移动端') }
] as const;
const contributorOptions = [
  { value: 'team', label: copy('团队') },
  { value: 'individual', label: copy('个人') }
] as const;
const sortOptions = [
  { value: 'default', label: copy('默认') },
  { value: 'updated', label: copy('最近更新') },
  { value: 'heat', label: copy('热度值') }
] as const;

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
  clear,
  section
}: {
  group: string | null;
  renderFilters?(options: { value: string; label: string }[]): ReactNode;
  category: HubKind;
  search: string;
  clear: () => void;
  /** Section form: the host page owns the heading and the account chip, and
      the rows stay a preview handing off to the full community view. */
  section?: { limit: number; onViewMore: () => void };
}) {
  const { user } = useAuth();
  const connection = useCommunityConnection();
  const now = useCommunityTime();
  const account = connection.data?.enabled ? connection.data.account : null;
  const canBrowse = !connection.isError && canAccessCommunityMarkets(connection.data, now);
  const locale = useInterfaceLanguage().startsWith('en') ? 'en' : 'zh-CN';
  const term = useDebouncedTerm(search.trim());
  const [sort, setSort] = useState<CommunitySort>('default');
  const [filters, setFilters] = useState<DirectoryFilters>(emptyFilters);
  const query = useInfiniteQuery({
    queryKey: communityDirectoryQueryKey({
      subjectId: authSubjectId(user),
      tenantId: user?.tenantId,
      accountId: account?.id,
      locale,
      category,
      term,
      sort,
      tags: filters.tags,
      publishers: filters.publishers,
      system: filters.system,
      clientType: filters.clientType,
      contributor: filters.contributor
    }),
    queryFn: ({ signal, pageParam }) =>
      apiGet<CommunityDirectoryData>(communityDirectoryPath, {
        signal,
        query: {
          locale,
          category,
          ...(term ? { q: term } : {}),
          sort,
          ...(filters.tags.length ? { tag: filters.tags } : {}),
          ...(filters.publishers.length ? { publisher: filters.publishers } : {}),
          ...(filters.system ? { system: filters.system } : {}),
          ...(filters.clientType ? { clientType: filters.clientType } : {}),
          ...(filters.contributor ? { contributor: filters.contributor } : {}),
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
  // Facets feed the filter panel's value domains and counts; a failure only
  // degrades those two multi-selects, the fixed enums stay usable.
  const facets = useQuery({
    queryKey: [
      'community-directory-facets',
      authSubjectId(user),
      user?.tenantId,
      account?.id,
      locale,
      category
    ],
    queryFn: ({ signal }) =>
      apiGet<CommunityDirectoryFacets>(communityFacetsPath, {
        signal,
        query: { locale, category }
      }),
    enabled: canBrowse,
    retry: false,
    staleTime: communityDirectoryStaleMs,
    placeholderData: keepPreviousData
  });
  const plugins = query.data?.pages.flatMap((page) => page.plugins) ?? [];
  const tags = new Set(plugins.flatMap((row) => row.tags.filter((tag) => !isProductTagLabel(tag))));
  if (group && search.trim() && !isProductTagLabel(group)) tags.add(group);
  const accountChip = connection.data?.enabled ? (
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
  ) : null;
  const accountNotices = connection.data?.enabled ? (
    <CommunityAccount
      noticesOnly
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
  ) : null;
  return (
    <>
      {canBrowse && (
        <CommunityDirectoryToolbar
          sort={sort}
          onSort={setSort}
          filters={filters}
          onFilters={setFilters}
          facets={facets}
        />
      )}
      {canBrowse && renderFilters?.([...tags].map((tag) => ({ value: tag, label: tag })))}
      {/* The section form's caller renders the chip beside its own heading; the
          full view keeps the notice rows here and the chip on the list header. */}
      {connection.isError ? (
        <LoadFailure title={copy('无法读取社区授权状态')} onRetry={connection.refetch} />
      ) : (
        !section && accountNotices
      )}
      {canBrowse ? (
        section ? (
          <CommunitySectionRows
            category={category}
            query={query}
            group={group}
            search={search}
            clear={clear}
            limit={section.limit}
            onViewMore={section.onViewMore}
          />
        ) : (
          <DirectoryRows
            category={category}
            query={query}
            group={group}
            search={search}
            clear={clear}
            headerControls={accountChip}
          />
        )
      ) : (
        // The unlinked state's one account entry is the chip beside the empty
        // state; the notice strip above stays empty until an account exists.
        !connection.isError &&
        connection.data?.enabled && (
          <>
            <CommunityAccount
              chipOnly
              key={JSON.stringify([
                category,
                authSubjectId(user),
                user?.tenantId,
                connection.data.settingsUrl
              ])}
              category={category}
              status={connection.data}
              reload={() => connection.refetch()}
            />
            <ContentState title={copy('请先在插件中心启用灵玑社区。')} />
          </>
        )
      )}
    </>
  );
}

const communitySectionPreviewLimit = 5;

function CommunitySectionRows({
  category,
  query,
  group,
  search,
  clear,
  limit,
  onViewMore
}: {
  category: HubKind;
  query: UseInfiniteQueryResult<InfiniteData<CommunityDirectoryData>, Error>;
  group: string | null;
  search: string;
  clear: () => void;
  limit: number;
  onViewMore: () => void;
}) {
  if (query.isError)
    return <LoadFailure title={copy('无法读取社区目录')} onRetry={query.refetch} />;
  if (!query.data) return <CapabilityListSkeleton heading label={copy('正在读取目录')} />;
  const total = query.data.pages[0]?.total ?? 0;
  if (!total) return <ContentState title={copy('此分类暂无可用内容')} />;
  return (
    <>
      <DirectoryRows
        category={category}
        query={query}
        group={group}
        search={search}
        clear={clear}
        rowLimit={limit}
      />
      {total > limit && (
        <p className="plugin-directory-more">
          <Button onClick={onViewMore}>{copy('查看更多')}</Button>
        </p>
      )}
    </>
  );
}

function CommunityDirectoryToolbar({
  sort,
  onSort,
  filters,
  onFilters,
  facets
}: {
  sort: CommunitySort;
  onSort(sort: CommunitySort): void;
  filters: DirectoryFilters;
  onFilters(update: DirectoryFilters): void;
  facets: FacetsQuery;
}) {
  const facetEntries = (list: CommunityDirectoryFacets['tags']) => list ?? [];
  const publisherLabel = (value: string) =>
    facetEntries(facets.data?.publishers).find((entry) => entry.value === value)?.label ?? value;
  const tagLabel = (value: string) =>
    facetEntries(facets.data?.tags).find((entry) => entry.value === value)?.label ?? value;
  const systemLabel = (value: string) =>
    facetEntries(facets.data?.platforms).find((entry) => entry.value === value)?.label ?? value;
  const clientLabel = (value: string) =>
    clientTypeOptions.find((option) => option.value === value)?.label ?? value;
  const contributorLabel = (value: string) =>
    contributorOptions.find((option) => option.value === value)?.label ?? value;
  return (
    <ListToolbar divided className="community-directory-toolbar">
      <label className="community-directory-sort">
        {copy('排序')}
        <Select
          value={sort}
          aria-label={copy('排序')}
          options={sortOptions.map((option) => ({ ...option }))}
          onChange={(value) => onSort(value as CommunitySort)}
        />
      </label>
      <Popover
        trigger="click"
        placement="bottomLeft"
        content={<CommunityFilterPanel filters={filters} onFilters={onFilters} facets={facets} />}
      >
        <IconButton label={copy('筛选')} icon={<SlidersHorizontal size={16} />} />
      </Popover>
      {(filters.tags.length > 0 ||
        filters.publishers.length > 0 ||
        filters.system ||
        filters.clientType ||
        filters.contributor) && (
        <span className="community-directory-chips">
          {filters.tags.map((tag) => (
            <Tag
              key={'tag:' + tag}
              closable
              onClose={(event) => {
                event.preventDefault();
                onFilters({ ...filters, tags: filters.tags.filter((item) => item !== tag) });
              }}
            >
              {copy('场景分类')} · {tagLabel(tag)}
            </Tag>
          ))}
          {filters.publishers.map((publisher) => (
            <Tag
              key={'publisher:' + publisher}
              closable
              onClose={(event) => {
                event.preventDefault();
                onFilters({
                  ...filters,
                  publishers: filters.publishers.filter((item) => item !== publisher)
                });
              }}
            >
              {copy('发布方')} · {publisherLabel(publisher)}
            </Tag>
          ))}
          {filters.system && (
            <Tag
              closable
              onClose={(event) => {
                event.preventDefault();
                onFilters({ ...filters, system: '' });
              }}
            >
              {copy('适配系统')} · {systemLabel(filters.system)}
            </Tag>
          )}
          {filters.clientType && (
            <Tag
              closable
              onClose={(event) => {
                event.preventDefault();
                onFilters({ ...filters, clientType: '' });
              }}
            >
              {copy('客户端')} · {clientLabel(filters.clientType)}
            </Tag>
          )}
          {filters.contributor && (
            <Tag
              closable
              onClose={(event) => {
                event.preventDefault();
                onFilters({ ...filters, contributor: '' });
              }}
            >
              {copy('贡献主体')} · {contributorLabel(filters.contributor)}
            </Tag>
          )}
          <Button type="text" onClick={() => onFilters(emptyFilters)}>
            {copy('重置筛选')}
          </Button>
        </span>
      )}
    </ListToolbar>
  );
}

function CommunityFilterPanel({
  filters,
  onFilters,
  facets
}: {
  filters: DirectoryFilters;
  onFilters(update: DirectoryFilters): void;
  facets: FacetsQuery;
}) {
  const tagEntries = facets.data?.tags ?? [];
  const publisherEntries = facets.data?.publishers ?? [];
  const platformCounts = new Map(
    (facets.data?.platforms ?? []).map((entry) => [entry.value, entry.count])
  );
  const facetsUnavailable = facets.isError && !facets.data;
  return (
    <div className="community-directory-filters">
      <fieldset>
        <legend>{copy('场景分类')}</legend>
        {facetsUnavailable ? (
          <p className="community-filters-unavailable">{copy('暂时无法读取筛选条件')}</p>
        ) : tagEntries.length === 0 ? (
          <p className="community-filters-unavailable">{copy('暂无场景分类')}</p>
        ) : (
          <Checkbox.Group
            className="community-directory-filter-options"
            value={filters.tags}
            options={tagEntries.map((entry) => ({
              value: entry.value,
              label: `${entry.label ?? entry.value}（${entry.count}）`
            }))}
            onChange={(values) => onFilters({ ...filters, tags: values as string[] })}
          />
        )}
      </fieldset>
      <fieldset>
        <legend>{copy('发布方')}</legend>
        {facetsUnavailable ? (
          <p className="community-filters-unavailable">{copy('暂时无法读取筛选条件')}</p>
        ) : publisherEntries.length === 0 ? (
          <p className="community-filters-unavailable">{copy('暂无发布方')}</p>
        ) : (
          <Checkbox.Group
            className="community-directory-filter-options"
            value={filters.publishers}
            options={publisherEntries.map((entry) => ({
              value: entry.value,
              label: (
                <span className="community-filter-publisher">
                  {entry.image && (
                    <img src={entry.image} width={16} height={16} alt="" loading="lazy" />
                  )}
                  {entry.label ?? entry.value}（{entry.count}）
                </span>
              )
            }))}
            onChange={(values) => onFilters({ ...filters, publishers: values as string[] })}
          />
        )}
      </fieldset>
      <fieldset>
        <legend>{copy('适配系统')}</legend>
        <Radio.Group
          value={filters.system}
          options={[
            { value: '', label: copy('全部') },
            ...systemOptions.map((value) => ({
              value,
              label: `${value}${platformCounts.has(value) ? `（${platformCounts.get(value)}）` : ''}`
            }))
          ]}
          onChange={(event) =>
            onFilters({ ...filters, system: event.target.value as SingleFilter })
          }
        />
      </fieldset>
      <fieldset>
        <legend>{copy('贡献主体')}</legend>
        <Radio.Group
          value={filters.contributor}
          options={[
            { value: '', label: copy('全部') },
            ...contributorOptions.map((o) => ({ ...o }))
          ]}
          onChange={(event) =>
            onFilters({ ...filters, contributor: event.target.value as ContributorFilter })
          }
        />
      </fieldset>
      <fieldset>
        <legend>{copy('客户端')}</legend>
        <Radio.Group
          value={filters.clientType}
          options={[
            { value: '', label: copy('全部') },
            ...clientTypeOptions.map((o) => ({ ...o }))
          ]}
          onChange={(event) =>
            onFilters({ ...filters, clientType: event.target.value as ClientFilter })
          }
        />
      </fieldset>
      {/* The community site keys industries by page content ids this host does
          not mirror, so the dimension stays presented but not selectable. */}
      <fieldset>
        <legend>{copy('适用行业')}</legend>
        <p className="community-filters-unavailable">{copy('适用行业筛选暂未开放。')}</p>
      </fieldset>
    </div>
  );
}

function DirectoryRows({
  category,
  query,
  group,
  search,
  clear,
  headerControls,
  rowLimit
}: {
  category: HubKind;
  query: UseInfiniteQueryResult<InfiniteData<CommunityDirectoryData>, Error>;
  group: string | null;
  search: string;
  clear: () => void;
  headerControls?: ReactNode;
  /** Section preview: render at most this many rows; the caller owns the
      pagination and count handoff. */
  rowLimit?: number;
}) {
  if (!skillInstallation) return <UnavailableSurface />;
  const { useSkillHubInstalled, skillHubApi, SessionSkillInstall } = skillInstallation;

  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const installed = useSkillHubInstalled();
  const [installing, setInstalling] = useState<Record<string, boolean>>({});
  const [installErrors, setInstallErrors] = useState<Record<string, string>>({});
  const [review, setReview] = useState<{ acquisitionIds: string[] } | null>(null);
  const uninstall = useMutation({
    mutationFn: async (skillId: string) => {
      await skillHubApi.uninstall(skillId);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: installedSkillCatalogKey }),
        queryClient.invalidateQueries({ queryKey: queryKeys.skillHub.installed }),
        queryClient.invalidateQueries({ queryKey: queryKeys.selfSkills.skills })
      ]);
    }
  });
  const invalidateInstalled = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: installedSkillCatalogKey }),
      queryClient.invalidateQueries({ queryKey: queryKeys.skillHub.installed })
    ]);
  const install = async (row: CommunityDirectoryRow) => {
    setInstallErrors((prev) => {
      const next = { ...prev };
      delete next[row.id];
      return next;
    });
    setInstalling((prev) => ({ ...prev, [row.id]: true }));
    try {
      let version = row.latestVersion;
      if (!version) {
        const detail = await skillHubApi.detail('community', row.id);
        version =
          detail.data.latestVersion ??
          detail.data.versions.find((entry) => entry.packageAvailable)?.version;
      }
      if (!version) throw new Error(copy('暂无可安装的版本。'));
      const previewed = (
        await skillHubApi.previewAcquisition({
          sourceKey: 'community',
          remoteAssetId: row.id,
          version
        })
      ).data;
      if (!previewed.installable || previewed.status === 'failed' || previewed.failure) {
        // Blocking findings need the human confirmation surface; the previewed
        // acquisition already exists server-side, so the modal reviews it by id.
        setReview({ acquisitionIds: [previewed.id] });
        return;
      }
      await skillHubApi.confirmMany([previewed.id]);
      await invalidateInstalled();
    } catch (error) {
      setInstallErrors((prev) => ({
        ...prev,
        [row.id]:
          error instanceof Error && error.message ? error.message : copy('安装未完成，请重试。')
      }));
    } finally {
      setInstalling((prev) => ({ ...prev, [row.id]: false }));
    }
  };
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
      <CapabilityList title={copy(hubNames[category])} controls={headerControls}>
        {(rowLimit ? rows.slice(0, rowLimit) : rows).map((row) => {
          const tags = row.tags.filter((t) => !isProductTagLabel(t));
          // The hub list corroborates the local install; when it is unavailable
          // the card falls back to offering the install flow.
          const match = installed.data?.find(
            (item) => item.sourceKey === 'community' && item.remoteAssetId === row.id
          );
          // This directory also lists plugins and agents, while SkillHub's
          // acquisition and launch APIs only install skills.
          const canUse = category === 'skills' && !!(match?.skill && match.revisionId);
          return (
            <CapabilityListItem
              key={row.id}
              name={row.name}
              description={row.summary}
              icon={<CommunityRowIcon row={row} category={category} />}
              status={
                <>
                  <CommunityPublisherBadge publisher={row.publisher} />
                  <ExternalLink size={14} aria-label={copy('在社区查看')} />
                </>
              }
              link={{ to: row.detailUrl, target: '_blank', rel: 'noopener noreferrer' }}
              meta={<CommunityRowMeta tags={tags} heat={row.heat} />}
              actions={
                category !== 'skills' ? undefined : canUse ? (
                  <>
                    <Button
                      onClick={() => {
                        const state = {
                          launchInstalledSkill: {
                            skillId: match!.skill!.id,
                            revisionId: match!.revisionId!,
                            name: row.name
                          }
                        };
                        // Inside the market main tab the private router owns no
                        // /session route; hand the launch to the host router.
                        if (!hostNavigate('/session', state))
                          navigate('/session', { state });
                      }}
                    >
                      {copy('使用')}
                    </Button>
                    <ConfirmActionButton
                      renderTrigger={(requestConfirmation) => (
                        <Dropdown
                          menu={{
                            items: [
                              {
                                key: 'uninstall',
                                label: copy('卸载'),
                                onClick: requestConfirmation
                              }
                            ]
                          }}
                          trigger={['click']}
                        >
                          <Button type="text" aria-label={copy('更多操作')} icon={<Ellipsis />} />
                        </Dropdown>
                      )}
                      confirmationTone="danger"
                      confirmTitle={copy('卸载「{{name}}」？', { name: row.name })}
                      confirmLabel={copy('卸载')}
                      confirmContent={
                        <p>
                          {copy('将移除本机安装的该技能及其采集记录，社区端的原技能不受影响。')}
                        </p>
                      }
                      describeError={describeUninstallError}
                      onConfirm={() => uninstall.mutateAsync(match!.skill!.id)}
                    />
                  </>
                ) : (
                  <>
                    <Button
                      type="primary"
                      loading={!!installing[row.id]}
                      onClick={() => void install(row)}
                    >
                      {copy('安装')}
                    </Button>
                    {installErrors[row.id] && (
                      <StatusNotice
                        as="span"
                        tone="error"
                        className="community-install-error"
                        role="alert"
                        title={installErrors[row.id]}
                      >
                        {installErrors[row.id]}
                      </StatusNotice>
                    )}
                  </>
                )
              }
            />
          );
        })}
      </CapabilityList>
      {!rowLimit && query.hasNextPage && (
        <p className="plugin-directory-more">
          <Button onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
            {query.isFetchingNextPage ? copy('正在加载') : copy('加载更多')}
          </Button>
        </p>
      )}
      {!rowLimit && (
        <p className="plugin-directory-count">
          {copy(category === 'plugins' ? '共 {{count}} 个插件' : '共 {{count}} 项', {
            count: total
          })}
        </p>
      )}
      {review && (
        <SessionSkillInstall
          start={review}
          scope="community-directory"
          onClose={() => setReview(null)}
        />
      )}
    </div>
  );
}

function CommunityRowIcon({ row, category }: { row: CommunityDirectoryRow; category: HubKind }) {
  const fallback =
    category === 'agents' ? (
      <Bot size={32} aria-hidden />
    ) : (
      <CapabilityCatalogMark category={category} />
    );
  const src =
    row.iconUrl && /^(?:https?:\/\/|\/(?!\/)|data:image\/)/i.test(row.iconUrl)
      ? row.iconUrl
      : undefined;
  return (
    <ResourceIconImage src={src} size={32}>
      {fallback}
    </ResourceIconImage>
  );
}

function CommunityPublisherBadge({ publisher }: { publisher: CommunityDirectoryRow['publisher'] }) {
  if (!publisher) return null;
  const label =
    publisher.kind === 'individual'
      ? copy('个人发布')
      : publisher.label || (publisher.kind === 'catalog' ? copy('外部收录') : publisher.label);
  return (
    <span className="community-publisher-badge" title={label}>
      {publisher.kind === 'official' && <BadgeCheck size={14} aria-hidden />}
      {publisher.kind === 'team' && publisher.logoUrl && (
        <ResourceIconImage src={publisher.logoUrl} size={14} />
      )}
      {label}
    </span>
  );
}

function CommunityRowMeta({ tags, heat }: { tags: string[]; heat?: number | null }) {
  return (
    <>
      {tags.length > 0 && <GlobalTagList labels={tags.slice(0, 3)} size="small" />}
      {tags.length > 3 && (
        <span className="community-row-more-tags" title={tags.join('、')}>
          +{tags.length - 3}
        </span>
      )}
      {!!heat && heat > 0 && (
        <span className="community-row-heat" title={copy('热度值')}>
          <Flame size={12} aria-hidden />
          {formatHeat(heat)}
        </span>
      )}
    </>
  );
}

function formatHeat(heat: number) {
  if (heat < 1000) return String(heat);
  const thousands = (heat / 1000).toFixed(1).replace(/\.0$/, '');
  return thousands + 'k';
}

/** Hub codes only; process output and remote messages are never rendered. */
function describeUninstallError(error: unknown) {
  if (error instanceof ApiError) {
    const code = apiProblemCode(error);
    if (code === 'hub_not_found' || code === 'skill_not_found')
      return copy('此技能的采集安装记录不存在，可能已被卸载。');
    if (code === 'skill_unauthorized' || code === 'skill_forbidden')
      return copy('当前账号没有卸载此技能的权限。');
  }
  return copy('卸载未完成，请检查网络后重试。');
}
