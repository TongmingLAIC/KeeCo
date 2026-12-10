import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import {
  ListRow,
  PageActionsSlot,
  PageHeader,
  PagePanel
} from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { Button, Select } from '@keeco/components/basic';
import { ApiError } from '@keeco/shared/api/errors';
import { pluginGovernanceApi } from '@keeco/shared/api/runtimePlugins';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { useQuery } from '@tanstack/react-query';
import { Puzzle } from 'lucide-react';
import { useContext, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ManagementScopeContext } from '../../../shared/auth/ManagementScopeContext';
import { PluginGovernanceDetail, PluginStatusTag } from './PluginGovernanceDetail';
import { EnterpriseCreatorReviewEntry } from './EnterpriseCreatorReviews';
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
  const rowFocus = useRef<HTMLElement | null>(null);
  const returnScroll = useRef<{ element: HTMLElement; top: number }[]>([]);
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
  useEffect(() => {
    if (key) return;
    rowFocus.current?.focus({ preventScroll: true });
    for (const { element, top } of returnScroll.current) element.scrollTop = top;
  }, [key]);
  const visible = (query.data?.entries ?? []).filter(
    (row) =>
      (!source || row.source === source) &&
      (!status || row.status === status) &&
      [row.name, row.identifier, row.entryId].some((value) =>
        value.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase())
      )
  );
  const activeFilters = Boolean(term.trim() || source || status);
  const denied = lost || restricted(query.error) || (!!key && restricted(detail.error));
  const missing = key && query.data && !query.data.entries.some((row) => row.key === key);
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
              ) : detail.error ? (
                <ContentState
                  tone="error"
                  title="插件详情读取失败"
                  description={detail.error.message || undefined}
                  actions={
                    <Button loading={detail.isFetching} onClick={() => void refresh()}>
                      重试
                    </Button>
                  }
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
      <div className="governance-page keeco-plugin-page">
        <PageHeader
          title="插件治理"
          description="查看当前服务加载的插件，管理企业安装插件的启用状态与配置。"
          actions={
            <>
              {observedAt && <span className="keeco-plugin-observed">更新于 {observedAt}</span>}
              <EnterpriseCreatorReviewEntry kind="plugin" tenantId={tenantId} />
              <Button loading={query.isFetching} onClick={() => void refresh()}>
                刷新
              </Button>
            </>
          }
        />
        <PagePanel flush aria-label="插件列表" aria-busy={query.isPending}>
          <div className="governance-filter-bar">
            <UnifiedSearchInput
              className="governance-filter-search"
              aria-label="搜索插件"
              placeholder="搜索名称或插件标识"
              value={term}
              onChange={(q) => setFilter({ q })}
            />
            <Select
              aria-label="来源"
              className="governance-filter-select"
              value={source}
              options={options(sourceOptions, '全部来源')}
              onChange={(value: string) => setFilter({ source: value })}
            />
            <Select
              aria-label="运行状态"
              className="governance-filter-select"
              value={status}
              options={options(statusOptions, '全部状态')}
              onChange={(value: string) => setFilter({ status: value })}
            />
            {activeFilters && (
              <Button type="text" onClick={clearFilters}>
                清除筛选
              </Button>
            )}
            <PageActionsSlot />
          </div>
          {query.error && query.data && !denied && (
            <StatusNotice as="div" tone="error" className="governance-panel-notice" role="alert">
              刷新失败，当前显示上次结果。
              <Button type="link" loading={query.isFetching} onClick={() => void refresh()}>
                重试
              </Button>
            </StatusNotice>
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
              <div className="keeco-plugin-columns" aria-hidden>
                {['插件', '来源', '当前版本', '运行状态', '当前情况', '管理权限'].map((t) => (
                  <span key={t}>{t}</span>
                ))}
              </div>
              {visible.map((row, index) => (
                <ListRow
                  key={row.key}
                  className="keeco-plugin-record"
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
                    rowFocus.current = document.querySelector<HTMLElement>(
                      '[data-plugin-key="' + CSS.escape(row.key) + '"]'
                    );
                    returnScroll.current = [];
                    for (let el = rowFocus.current?.parentElement; el; el = el.parentElement) {
                      if (el.scrollHeight > el.clientHeight)
                        returnScroll.current.push({ element: el, top: el.scrollTop });
                    }
                    setParams((previous) => {
                      const next = new URLSearchParams(previous);
                      next.set('plugin', row.key);
                      return next;
                    });
                  }}
                >
                  <span className="keeco-plugin-name">
                    <strong>{row.name}</strong>
                    <small>{row.identifier}</small>
                  </span>
                  <span className="keeco-plugin-source">
                    {row.source}
                    <small>{row.publisher}</small>
                  </span>
                  <span className="keeco-plugin-version">{row.version}</span>
                  <span className="keeco-plugin-status">
                    <PluginStatusTag status={row.status} />
                  </span>
                  <span className="keeco-plugin-situation">
                    {row.situation}
                    {row.note ? <small>{row.note}</small> : null}
                  </span>
                  <span className="keeco-plugin-right">
                    {row.manageable ? '可管理' : '只读'}
                    {row.manageable ? null : <small>{row.permission}</small>}
                  </span>
                  <span className="keeco-plugin-compact-line">
                    {row.status} · {row.manageable ? '可管理' : '只读 / ' + row.permission}
                  </span>
                  <span className="keeco-plugin-compact-line">
                    {row.note ? `${row.situation} · ${row.note}` : row.situation}
                  </span>
                  <span className="keeco-plugin-compact-line">
                    {row.source} · {row.publisher}
                  </span>
                </ListRow>
              ))}
            </div>
          ) : (
            <ContentState
              icon={<Puzzle size={32} aria-hidden />}
              title={activeFilters ? '没有匹配的插件' : '当前服务暂无可见插件'}
              description={activeFilters ? '调整搜索词、来源或状态后再试。' : undefined}
              actions={activeFilters ? <Button onClick={clearFilters}>清除筛选</Button> : undefined}
            />
          )}
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}
