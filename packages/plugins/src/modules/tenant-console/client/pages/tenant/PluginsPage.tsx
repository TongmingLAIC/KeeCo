import { ContentState } from '@keeco/components/basic/ContentState';
import { ListRow, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { Button, LoadFailure, Select, Tag } from '@keeco/components/basic';
import { ApiError } from '@keeco/shared/api/errors';
import { pluginGovernanceApi } from '@keeco/shared/api/runtimePlugins';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { useQuery } from '@tanstack/react-query';
import { Puzzle } from 'lucide-react';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { PluginGovernanceDetail, PluginStatusTag } from './PluginGovernanceDetail';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { EnterpriseResult } from './EnterpriseResult';
import { EnterpriseCreatorReviewEntry } from './EnterpriseCreatorReviews';
import { TenantCatalogRefresh, TenantCatalogRows, TenantListToolbar } from './TenantListToolbar';
import './PluginGovernance.css';

const sourceOptions = ['内置', 'KeeCo 扩展', '自建扩展'];
const statusOptions = [
  '已加载',
  '已停用',
  '启用中',
  '停用中',
  '停止未确认',
  '加载失败',
  '未确认加载'
];
const options = (labels: string[], all: string) =>
  ['', ...labels].map((value) => ({ label: value || all, value }));
const restricted = (e: unknown) => e instanceof ApiError && [401, 403, 404].includes(e.status);

export default function PluginsPage() {
  const tenantId = useContext(ManagementScopeContext)?.tenantId;
  const subject = authSubjectId(useContext(AuthContext)?.user);
  return tenantId ? (
    <Governance key={tenantId + '/' + subject} tenantId={tenantId} subject={subject} />
  ) : (
    <ProPageContainer surface="admin">
      <ContentState layout="fill" tone="warning" title="请先进入企业管理" />
    </ProPageContainer>
  );
}

function Governance({ tenantId, subject }: { tenantId: string; subject: string | undefined }) {
  const [params, setParams] = useSearchParams();
  const key = params.get('plugin');
  const term = params.get('q') ?? '';
  const source = sourceOptions.includes(params.get('source') ?? '') ? params.get('source')! : '';
  const status = statusOptions.includes(params.get('status') ?? '') ? params.get('status')! : '';
  const [lost, setLost] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const listReturn = useRef<{ key: string; scroll: number } | null>(null);
  const query = useQuery({
    queryKey: ['cordis-governance', tenantId, subject],
    queryFn: ({ signal }) => pluginGovernanceApi.list(tenantId, signal),
    retry: false
  });
  const detail = useQuery({
    queryKey: ['cordis-governance', tenantId, subject, key],
    queryFn: ({ signal }) => pluginGovernanceApi.detail(tenantId, key!, signal),
    enabled: !!key,
    retry: false
  });
  const refresh = async () => {
    const [list, single] = await Promise.all([query.refetch(), key ? detail.refetch() : undefined]);
    if (!list.error && !single?.error) setLost(false);
  };
  const back = () =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete('plugin');
        return next;
      },
      { replace: true }
    );
  function setFilter(values: Partial<Record<'q' | 'source' | 'status', string>>) {
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        for (const [name, value] of Object.entries(values)) {
          if (value) next.set(name, value);
          else next.delete(name);
        }
        return next;
      },
      { replace: true }
    );
  }
  const clearFilters = () => setFilter({ q: '', source: '', status: '' });
  useLayoutEffect(() => {
    if (key || !listReturn.current || !query.data) return;
    const { key: plugin, scroll } = listReturn.current;
    root.current
      ?.querySelector<HTMLElement>(`[data-plugin-key="${CSS.escape(plugin)}"]`)
      ?.focus({ preventScroll: true });
    const main = root.current?.closest('main');
    if (main) main.scrollTop = scroll;
    listReturn.current = null;
  }, [key, query.data]);
  const visible = (query.data?.entries ?? []).filter(
    (row) =>
      (!source || row.source === source) &&
      (!status || row.status === status) &&
      [row.name, row.identifier, row.entryId, row.publisher].some((value) =>
        value.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase())
      )
  );
  const activeFilters = Boolean(term.trim() || source || status);
  const denied = lost || restricted(query.error) || (!!key && restricted(detail.error));
  const selected = key ? query.data?.entries.find((row) => row.key === key) : undefined;
  const missing = key && query.data && !selected;
  const observedAt =
    query.data && new Date(query.data.observedAt).toLocaleTimeString('zh-CN', { hour12: false });

  if (key) {
    return (
      <ProPageContainer surface="admin">
        {detail.data && !denied && !missing ? (
          <PluginGovernanceDetail
            key={key}
            data={detail.data}
            tenantId={tenantId}
            refresh={refresh}
            onBack={back}
            stale={Boolean(query.error || detail.error)}
            refreshing={detail.isFetching}
            deny={() => {
              setLost(true);
              void refresh();
            }}
          />
        ) : detail.error && !denied && !missing ? (
          <EnterpriseResult
            failure
            title="插件详情读取失败"
            description="暂时无法读取插件状态，请刷新后重试。"
            actions={
              <>
                <Button onClick={back}>返回插件列表</Button>
                <Button type="primary" loading={detail.isFetching} onClick={() => void refresh()}>
                  刷新列表
                </Button>
              </>
            }
          >
            {selected && !query.error && (
              <FieldGrid
                columns={1}
                items={[
                  { label: '插件', value: selected.name },
                  { label: '当前状态', value: selected.status }
                ]}
              />
            )}
          </EnterpriseResult>
        ) : (
          <div className="governance-page">
            <PageHeader title="插件详情" back={{ label: '返回插件列表', onBack: back }} />
            <PagePanel>
              {denied ? (
                <ContentState
                  tone="warning"
                  title="当前授权无法查看此插件"
                  actions={<Button onClick={back}>返回插件列表</Button>}
                />
              ) : missing ? (
                <ContentState
                  title="此插件已不可见"
                  description="它可能已被移除，或当前企业不再安装它。"
                  actions={<Button onClick={back}>返回插件列表</Button>}
                />
              ) : (
                <ContentState busy title="正在读取插件详情" />
              )}
            </PagePanel>
          </div>
        )}
      </ProPageContainer>
    );
  }

  return (
    <ProPageContainer surface="admin">
      <div ref={root} className="governance-page keeco-plugin-page">
        <PageHeader
          title="插件治理"
          description="查看当前服务加载的插件，管理企业安装插件的启用状态与配置。"
          actions={
            <>
              <EnterpriseCreatorReviewEntry kind="plugin" tenantId={tenantId} />
              <TenantCatalogRefresh fetching={query.isFetching} onRefresh={refresh} />
            </>
          }
        />
        <PagePanel flush aria-label="插件列表" aria-busy={query.isPending}>
          <TenantListToolbar
            label="来源"
            moreFilterCount={status ? 1 : 0}
            value={source}
            options={options(sourceOptions, '全部来源')}
            onChange={(value) => setFilter({ source: value })}
            search={{
              'aria-label': '搜索插件名称、标识或发布方',
              placeholder: '搜索插件',
              value: term,
              onChange: (q) => setFilter({ q })
            }}
            onReset={activeFilters ? clearFilters : undefined}
          >
            <Select
              aria-label="运行状态"
              className="tenant-catalog-status-filter"
              value={status}
              options={options(statusOptions, '全部状态')}
              onChange={(value: string) => setFilter({ status: value })}
            />
          </TenantListToolbar>
          <TenantCatalogRows columns={['插件', '来源', '发布方', '当前版本', '运行状态']}>
            {query.error && query.data && !denied && (
              <LoadFailure
                title="刷新失败，当前显示上次结果。"
                isFetching={query.isFetching}
                onRetry={refresh}
              />
            )}
            {query.isPending ? (
              <ContentState busy title="正在读取插件状态" />
            ) : denied ? (
              <ContentState
                tone="warning"
                title="当前授权无法查看插件"
                description="需要企业的插件管理权限。"
                actions={
                  <Button loading={query.isFetching} onClick={() => void refresh()}>
                    重试
                  </Button>
                }
              />
            ) : !query.data ? (
              <ContentState
                tone="error"
                title="插件状态读取失败"
                description={query.error?.message || undefined}
                actions={
                  <Button loading={query.isFetching} onClick={() => void refresh()}>
                    重试
                  </Button>
                }
              />
            ) : visible.length ? (
              <div className="keeco-plugin-records" aria-label="插件记录">
                {visible.map((row, index) => (
                  <ListRow
                    key={row.key}
                    className="tenant-catalog-columns tenant-catalog-record"
                    data-plugin-key={row.key}
                    data-last-plugin={index === visible.length - 1 ? '' : undefined}
                    aria-label={[
                      row.name,
                      row.identifier,
                      row.version,
                      row.source,
                      row.publisher,
                      row.status,
                      row.situation,
                      row.note,
                      row.manageable ? '可管理' : '只读',
                      row.manageable ? '' : row.permission
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    onOpen={() => {
                      const main = root.current?.closest('main');
                      listReturn.current = {
                        key: row.key,
                        scroll: main?.scrollTop ?? 0
                      };
                      if (main) main.scrollTop = 0;
                      setParams((previous) => {
                        const next = new URLSearchParams(previous);
                        next.set('plugin', row.key);
                        return next;
                      });
                    }}
                  >
                    <span className="tenant-catalog-title">
                      <CapabilityCatalogMark category="plugins" src={row.icon} size={18} />
                      <span>
                        <strong>{row.name}</strong>
                        <small>{row.identifier}</small>
                      </span>
                    </span>
                    <span>
                      {row.source}
                      <small>
                        {row.manageable
                          ? '可管理'
                          : ['只读', row.permission].filter(Boolean).join(' · ')}
                      </small>
                    </span>
                    <span>
                      {row.publisher ? (
                        <Tag
                          className="tenant-list-badge"
                          data-tone="success"
                          variant="filled"
                          color="success"
                        >
                          {row.publisher}
                        </Tag>
                      ) : (
                        '—'
                      )}
                    </span>
                    <span>{row.version}</span>
                    <span className="keeco-plugin-status">
                      <PluginStatusTag status={row.status} />
                      <small>{[row.situation, row.note].filter(Boolean).join(' · ')}</small>
                    </span>
                  </ListRow>
                ))}
                <div className="tenant-catalog-count">
                  <span>当前显示 {visible.length} 条记录</span>
                  {observedAt && <span>更新于 {observedAt}</span>}
                </div>
              </div>
            ) : (
              <ContentState
                icon={<Puzzle size={32} aria-hidden />}
                title={activeFilters ? '没有匹配的插件' : '当前服务暂无可见插件'}
                description={activeFilters ? '调整搜索词、来源或状态后再试。' : undefined}
                actions={
                  activeFilters ? <Button onClick={clearFilters}>清除筛选</Button> : undefined
                }
              />
            )}
          </TenantCatalogRows>
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}
