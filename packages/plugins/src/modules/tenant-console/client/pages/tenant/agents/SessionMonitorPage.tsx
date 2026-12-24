import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Button,
  Switch,
  Disclosure,
  Tag,
  Grid,
  Input,
  Select,
  DatePicker,
  Table,
  InlineTabs
} from '@keeco/components/basic';
import { Info, MessageSquare } from 'lucide-react';
import { EnterpriseDetailHeader } from '../EnterpriseDetailHeader';
import { TenantListToolbar } from '../TenantListToolbar';
import { ProPageContainer } from '@keeco/components/advanced';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { apiGet, ApiError } from '@keeco/shared/api';
import { formatActivityDateTime, formatFullDateTime } from '@keeco/shared/format';
import { workflowRuns } from '@keeco/shared/pluginUI/workflowRuns';
import { rebaseAdminHref, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import dayjs from 'dayjs';
import './SessionMonitorPage.css';
import type { SessionMonitorRun } from './useSessionMonitorRuns';
import { SessionTraceReading } from './sessionTraceReading';
import { RefreshControl, useDebouncedParam } from './monitorControls';

import { presentMonitorEvent, states, type MonitorEvent } from './sessionMonitorEvents';
const base = '/api/v1/observability/sessions';
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function runTagColor(status: string) {
  if (status === 'failed') return 'error';
  if (status === 'succeeded') return 'success';
  if (status === 'running') return 'processing';
  if (status === 'pending' || status === 'canceling') return 'warning';
  return 'default';
}
interface EventPage {
  title: string;
  session?: EnterpriseSession;
  contentAccess?: boolean;
  reset: boolean;
  cursor: string;
  events: MonitorEvent[];
}
function SessionEvents({ id, tid }: { id: string; tid: string }) {
  const [events, setEvents] = useState<MonitorEvent[]>([]);
  const [params, setParams] = useSearchParams();
  const { pathname, state } = useLocation();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [session, setSession] = useState<EnterpriseSession>();
  const [contentAccess, setContentAccess] = useState(false);
  const tab = params.get('view') === 'authorizations' ? 'authorizations' : 'events';
  const setTab = (view: string, runId?: string, callId?: string) => {
    const q = new URLSearchParams(params);
    q.set('view', view);
    q.delete('approvalRun');
    q.delete('approvalCall');
    if (runId && callId) {
      q.set('approvalRun', runId);
      q.set('approvalCall', callId);
    }
    q.delete('authorizationPage');
    setParams(q, { state, replace: true });
  };
  const [important, setImportant] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [lastRead, setLastRead] = useState<string>();
  const [attempt, setRetry] = useState(0);
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  pausedRef.current = paused;
  useEffect(() => {
    const controller = new AbortController();
    let cursor = '';
    const schedule = (delay: number) => {
      if (pausedRef.current) return;
      timerRef.current = setTimeout(read, delay);
    };
    setError('');
    setLoading(true);
    async function read() {
      try {
        const page = await apiGet<EventPage>(base + '/' + encodeURIComponent(id) + '/events', {
          query: { tenantId: tid, ...(cursor ? { cursor } : {}) },
          signal: controller.signal
        });
        if (controller.signal.aborted) return;
        setLastRead(new Date().toISOString());
        setTitle(page.title);
        setSession(page.session);
        setContentAccess(Boolean(page.contentAccess));
        setLoading(false);
        setError('');
        if (page.reset) {
          cursor = '';
          setEvents([]);
          schedule(100);
          return;
        }
        const firstPage = !cursor;
        cursor = page.cursor;
        if (firstPage || page.events.length)
          setEvents((previous) => (firstPage ? page.events : [...previous, ...page.events]));
        schedule(page.events.length === 100 ? 0 : 3000);
      } catch (cause) {
        if (controller.signal.aborted) return;
        // Do not retain evidence after an authorization or resource-scope failure.
        if (cause instanceof ApiError && [400, 401, 403, 404].includes(cause.status)) {
          setEvents([]);
          setTitle('');
          setLastRead(undefined);
          setSession(undefined);
          setContentAccess(false);
        }
        setLoading(false);
        setError(cause instanceof Error ? cause.message : '会话记录加载失败');
      }
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(timerRef.current);
    };
  }, [id, tid, attempt]);
  const selectedRun = params.get('run');
  const runQuery = useQuery<SessionMonitorRun | null>({
    queryKey: ['session-monitor-run', tid, id, selectedRun],
    enabled: Boolean(selectedRun && session && !error),
    retry: false,
    gcTime: 0,
    refetchInterval: (query) => (paused || query.state.error ? false : 5000),
    queryFn: async ({ signal }) => {
      const result = await apiGet<{ items: SessionMonitorRun[] }>(base + '/run-history', {
        query: { tenantId: tid, runId: selectedRun },
        signal
      });
      return result.items.find((item) => item.id === selectedRun && item.sessionId === id) ?? null;
    }
  });
  const run = !error && !runQuery.error && session ? runQuery.data : undefined;
  const runIds = Array.from(new Set(events.flatMap((e) => (e.runId ? [e.runId] : []))));
  const visible = events.filter((e) => !important || presentMonitorEvent(e).attention);
  const runStatus = new Map<string, string>();
  for (const event of events)
    if (event.type === 'run.settled' && event.runId && event.status)
      runStatus.set(event.runId, event.status);
  if (session?.runId && session.status) runStatus.set(session.runId, session.status);
  if (run?.id && run.status) runStatus.set(run.id, run.status);
  const modelRequests = events.reduce(
    (sum, event) =>
      event.kind === 'model' ? sum + Math.max(event.requestFacts?.length ?? 0, 1) : sum,
    0
  );
  const returnToRun = typeof state?.monitorRunList === 'string';
  const returnHref = rebaseAdminHref(
    returnToRun ? '/tenant/agent/observability?' + state.monitorRunList : monitorPath(params),
    pathname
  );
  const returnLabel = returnToRun ? '返回运行详情' : '返回会话列表';
  const canceling =
    session?.status === 'canceling' ||
    run?.status === 'canceling' ||
    [...runStatus.values()].includes('canceling');
  const retry = () => {
    setRetry((n) => n + 1);
    if (selectedRun && session && !error) void runQuery.refetch();
  };
  const togglePause = () => {
    if (paused) retry();
    else clearTimeout(timerRef.current);
    setPaused(!paused);
  };
  const failure = run?.failureCode
    ? workflowRuns?.workflowFailurePresentation(run.failureCode)
    : null;
  return (
    <div className="session-monitor">
      <div className="enterprise-detail-grid session-detail-grid">
        <PagePanel className="session-trace-panel" aria-label="会话执行过程">
          <EnterpriseDetailHeader
            icon={MessageSquare}
            title={title || (session ? '未命名会话' : '会话执行过程')}
            meta={
              session && (
                <>
                  <Tag
                    variant="filled"
                    color={session.lifecycle === 'open' ? 'processing' : 'default'}
                  >
                    {states[session.lifecycle] ?? session.lifecycle}
                  </Tag>
                  <Tag variant="filled">{contentAccess ? '正文已授权' : '正文未授权'}</Tag>
                </>
              )
            }
            description={
              session && (
                <span className="session-trace-identity">
                  <span>{ownerLabel(session)}</span>
                  <time dateTime={session.updatedAt} title={formatFullDateTime(session.updatedAt)}>
                    {formatActivityDateTime(session.updatedAt)}
                  </time>
                  <span>
                    {runIds.length} 轮运行 · {modelRequests} 个模型请求
                  </span>
                </span>
              )
            }
          />
          {failure && (
            <StatusNotice as="p" tone="error" className="session-trace-failure">
              本轮运行失败 · {failure.title}
            </StatusNotice>
          )}
          <InlineTabs
            type="card"
            className="session-detail-tabs"
            activeKey={tab}
            onChange={setTab}
            items={[
              { key: 'events', label: '执行过程' },
              { key: 'authorizations', label: '工具授权' }
            ]}
          />
          {tab === 'events' && (
            <div className="session-detail-filter">
              <span>只看等待与授权</span>
              <Switch aria-label="只看等待与授权" checked={important} onChange={setImportant} />
              <span>{important ? '开启' : '关闭'}</span>
            </div>
          )}
          {tab === 'authorizations' &&
            (session ? (
              <SessionAuthorizations tid={tid} id={id} paused={paused} />
            ) : error ? (
              <ContentState
                tone="error"
                title="会话读取失败"
                description={error}
                actions={<Button onClick={retry}>重试</Button>}
              />
            ) : (
              <ContentState busy title={interfaceCopy('读取中')} />
            ))}
          {runQuery.error && selectedRun && tab === 'events' && (
            <StatusNotice
              as="div"
              tone="error"
              className="session-trace-failure"
              actions={
                <Button type="text" onClick={() => void runQuery.refetch()}>
                  重试
                </Button>
              }
            >
              本轮运行状态读取失败
            </StatusNotice>
          )}
          {tab !== 'events' ? null : loading && !events.length && !error ? (
            <ContentState busy title={interfaceCopy('读取中')} />
          ) : error && !events.length ? (
            <ContentState
              tone="error"
              title="会话记录读取失败"
              description={`${error}。重试只重新读取记录，不重新执行模型或工具。`}
              actions={<Button onClick={retry}>重试读取</Button>}
            />
          ) : !visible.length && !error ? (
            important ? (
              <ContentState
                title="没有等待或授权记录"
                description="这个会话目前没有等待回答或工具授权的过程。"
                actions={<Button onClick={() => setImportant(false)}>显示全部过程</Button>}
              />
            ) : (
              <ContentState
                title="暂无执行记录"
                description="会话开始运行后，模型请求、工具调用和等待会按轮次显示在这里。"
              />
            )
          ) : (
            <SessionTraceReading
              events={visible}
              contentAccess={contentAccess}
              runOrder={runIds}
              runStatus={runStatus}
              canceling={canceling}
              refreshError={error || undefined}
              lastRead={lastRead}
              onRetry={retry}
              onAuthorization={(runId, callId) => setTab('authorizations', runId, callId)}
            />
          )}
          <footer className="enterprise-detail-actions">
            <Button onClick={() => navigate(returnHref)}>{returnLabel}</Button>
            <Button
              type="primary"
              onClick={() => setTab(tab === 'events' ? 'authorizations' : 'events')}
            >
              {tab === 'events' ? '工具授权' : '执行过程'}
            </Button>
          </footer>
        </PagePanel>
        <PagePanel
          title="会话信息"
          className="enterprise-detail-facts"
          extra={<Info size={16} aria-hidden />}
        >
          {session && (
            <>
              <FieldGrid
                columns={1}
                items={[
                  { label: '模型请求', value: `${modelRequests} 次` },
                  { label: '最近运行', value: states[session.status] ?? session.status },
                  { label: '会话所属人', value: ownerLabel(session) }
                ]}
              />
              <Disclosure className="session-detail-more">
                <Disclosure.Summary>会话时间与标识</Disclosure.Summary>
                <FieldGrid
                  columns={1}
                  items={[
                    {
                      label: '所属类型',
                      value: ownerTypes[session.ownerType] ?? session.ownerType
                    },
                    { label: '运行轮次', value: `${runIds.length} 轮` },
                    {
                      label: '创建时间',
                      value: (
                        <time dateTime={session.createdAt} title={timeZone}>
                          {formatFullDateTime(session.createdAt)}
                        </time>
                      )
                    },
                    {
                      label: '最近更新',
                      value: (
                        <time dateTime={session.updatedAt} title={timeZone}>
                          {formatFullDateTime(session.updatedAt)}
                        </time>
                      )
                    },
                    { label: '会话 ID', value: id, copy: true },
                    { label: '所属人 ID', value: session.ownerId, copy: true }
                  ]}
                />
              </Disclosure>
            </>
          )}
          <div className="session-detail-refresh">
            <RefreshControl
              seconds={3}
              updatedAt={lastRead}
              paused={paused}
              failed={Boolean(error)}
              onTogglePause={togglePause}
              onRefresh={retry}
            />
          </div>
        </PagePanel>
      </div>
    </div>
  );
}

interface EnterpriseSession {
  requestCount?: number;
  id: string;
  title: string;
  ownerId: string;
  ownerType: string;
  ownerName: string | null;
  ownerEmail: string | null;
  lifecycle: string;
  status: string;
  runId: string | null;
  createdAt: string;
  updatedAt: string;
}
const ownerTypes: Record<string, string> = { human: '成员', agent: '智能体', service: '服务账号' };
function ownerLabel(s: EnterpriseSession) {
  return s.ownerName || s.ownerEmail || `${ownerTypes[s.ownerType] ?? '服务'}（未返回姓名）`;
}
function monitorPath(params: URLSearchParams, session?: string) {
  const q = new URLSearchParams(params);
  q.delete('session');
  q.delete('cursor');
  q.delete('run');
  q.delete('view');
  q.delete('authorizationPage');
  q.delete('approvalRun');
  q.delete('approvalCall');
  if (session) q.set('session', session);
  return '/tenant/session-monitor?' + q.toString();
}
interface Authorization {
  runId: string;
  callId: string;
  tool: string;
  status: string;
  reason: string | null;
  requestedAt: string;
  expiresAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  decidedByName: string | null;
  sideEffect: string | null;
  mode: string | null;
  source: string;
}
const policyDeciderLabels: ReadonlyArray<readonly [string, string]> = [
  ['policy:recheck:', '授权策略复核'],
  ['policy:tool-review:', '风险审查放行'],
  ['policy:denied:', '策略拒绝'],
  ['policy:mode-change:', '授权策略变更']
];
const deciderSentinelLabels: Record<string, string> = {
  expired: '已过期',
  'terminal-run': '运行已结束',
  'external-call-closed': '外部调用已关闭'
};
function deciderLabel(a: Authorization) {
  if (a.decidedByName) return a.decidedByName;
  const decidedBy = a.decidedBy;
  if (!decidedBy) return null;
  if (deciderSentinelLabels[decidedBy]) return deciderSentinelLabels[decidedBy];
  if (decidedBy.startsWith('peer:')) return '对端设备授权';
  for (const [prefix, label] of policyDeciderLabels) {
    if (decidedBy.startsWith(prefix)) return label;
  }
  return decidedBy;
}
const reasons: Record<string, string> = {
  'delegation-required': '需要权限委派',
  'operation-confirmation': '操作确认',
  'mandatory-confirmation': '必须确认'
};
const modes: Record<string, string> = {
  always_ask: '每次询问',
  on_demand: '按需询问',
  on_risk: '自动审查',
  full_access: '完全访问'
};
function SessionAuthorizations({ tid, id, paused }: { tid: string; id: string; paused: boolean }) {
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const runId = params.get('approvalRun') || undefined;
  const callId = params.get('approvalCall') || undefined;
  const page = Math.max(1, Number(params.get('authorizationPage')) || 1);
  const compact = Grid.useBreakpoint().lg === false;
  const setPage = (page: number) => {
    const q = new URLSearchParams(params);
    q.set('authorizationPage', String(page));
    setParams(q, { state, replace: true });
  };
  const data = useQuery({
    queryKey: ['management-session-authorizations', tid, id, page, runId, callId],
    queryFn: ({ signal }) =>
      apiGet<{ authorizations: Authorization[]; total: number }>(
        base + '/' + encodeURIComponent(id) + '/authorizations',
        { query: { tenantId: tid, page, runId, callId }, signal }
      ),
    retry: false,
    gcTime: 0,
    refetchInterval: paused ? false : 3000
  });
  if (data.error)
    return (
      <ContentState
        tone="error"
        title="工具授权读取失败"
        description={data.error.message}
        actions={<Button onClick={() => void data.refetch()}>重试</Button>}
      />
    );
  return (
    <>
      {runId && callId && (
        <div className="session-authorization-scope">
          <span>仅显示所选工具调用的授权记录</span>
          <Button
            type="text"
            onClick={() => {
              const q = new URLSearchParams(params);
              q.delete('approvalRun');
              q.delete('approvalCall');
              q.delete('authorizationPage');
              setParams(q, { state, replace: true });
            }}
          >
            查看全部授权记录
          </Button>
        </div>
      )}
      <Table<Authorization>
        className="session-authorizations"
        rowKey={(a) => a.source + ':' + a.runId + ':' + a.callId}
        size="small"
        loading={data.isLoading}
        dataSource={data.data?.authorizations ?? []}
        scroll={compact ? undefined : { x: 'max-content' }}
        showHeader={!compact}
        pagination={{
          current: page,
          pageSize: 20,
          hideOnSinglePage: true,
          total: data.data?.total ?? 0,
          showSizeChanger: false,
          onChange: setPage
        }}
        locale={{
          emptyText: (
            <ContentState
              title="暂无工具授权记录"
              description="智能体调用需要授权的工具时，申请和决定会记录在这里。"
            />
          )
        }}
        columns={
          compact
            ? [
                {
                  title: '工具授权',
                  render: (_, a) => (
                    <div className="session-monitor-record">
                      <strong>
                        {a.tool} · {states[a.status] ?? a.status}
                      </strong>
                      <span>{a.reason ? (reasons[a.reason] ?? a.reason) : '原因未记录'}</span>
                      <span>决定人 · {deciderLabel(a) || '未记录'}</span>
                      <span>
                        申请 {formatFullDateTime(a.requestedAt)} · 决定{' '}
                        {formatFullDateTime(a.decidedAt)}
                      </span>
                    </div>
                  )
                }
              ]
            : [
                {
                  title: '时间',
                  dataIndex: 'requestedAt',
                  render: (value: string) => (
                    <time dateTime={value} title={formatFullDateTime(value)}>
                      {dayjs(value).format('MM-DD HH:mm')}
                    </time>
                  )
                },
                { title: '工具', dataIndex: 'tool' },
                {
                  title: '授权决定',
                  dataIndex: 'status',
                  render: (v: string) => (
                    <Tag
                      variant="filled"
                      color={
                        v === 'pending'
                          ? 'warning'
                          : v === 'approved'
                            ? 'success'
                            : v === 'rejected'
                              ? 'error'
                              : undefined
                      }
                    >
                      {v === 'pending' ? '等待授权' : (states[v] ?? v)}
                    </Tag>
                  )
                }
              ]
        }
        expandable={{
          ...(runId && callId
            ? {
                expandedRowKeys: data.data?.authorizations.map(
                  (a) => a.source + ':' + a.runId + ':' + a.callId
                ),
                showExpandColumn: false
              }
            : {}),
          expandedRowRender: (a) => (
            <div className="session-monitor-authorization-detail">
              <FieldGrid
                items={[
                  {
                    label: '授权原因',
                    value: a.reason ? (reasons[a.reason] ?? a.reason) : '未记录'
                  },
                  {
                    label: '决定人',
                    value: deciderLabel(a) || '—'
                  },
                  { label: '申请时间', value: formatFullDateTime(a.requestedAt) },
                  { label: '决定时间', value: a.decidedAt ? formatFullDateTime(a.decidedAt) : '—' },
                  {
                    label: '授权策略',
                    value: a.mode ? (modes[a.mode] ?? a.mode) : '未记录'
                  },
                  {
                    label: '操作影响',
                    value:
                      (
                        {
                          none: '只读',
                          idempotent: '幂等写入',
                          'external-unknown': '外部操作'
                        } as Record<string, string>
                      )[a.sideEffect ?? ''] ?? '未记录'
                  },
                  {
                    label: '有效期至',
                    value: a.expiresAt ? formatFullDateTime(a.expiresAt) : '未记录'
                  },
                  { label: '运行 ID', value: a.runId, copy: true },
                  { label: '调用 ID', value: a.callId, copy: true }
                ]}
              />
            </div>
          )
        }}
      />
    </>
  );
}
const filterKeys = ['q', 'owner', 'status', 'lifecycle', 'from', 'to'] as const;

export default function SessionMonitorPage() {
  const { tid } = useAdminRouteQuery();
  const compact = Grid.useBreakpoint().md === false;
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const id = params.get('session') || '';
  const page = Math.max(1, Math.trunc(Number(params.get('page'))) || 1);
  const query = Object.fromEntries(
    filterKeys.flatMap((k) => (params.get(k)?.trim() ? [[k, params.get(k)!.trim()]] : []))
  );
  const filtered = Object.keys(query).length > 0;
  const [refreshing, setRefreshing] = useState(true);
  const [manualRefresh, setManualRefresh] = useState(false);
  const list = useQuery({
    queryKey: ['management-session-monitor', tid, query, page],
    queryFn: ({ signal }) =>
      apiGet<{ sessions: EnterpriseSession[]; total: number }>(base, {
        query: { tenantId: tid, ...query, page },
        signal
      }),
    enabled: !id,
    retry: false,
    gcTime: 0,
    refetchInterval: (query) => (refreshing && !query.state.error ? 15000 : false)
  });
  useEffect(() => {
    if (!list.isFetching) setManualRefresh(false);
  }, [list.isFetching]);
  const setFilters = (values: Partial<Record<(typeof filterKeys)[number], string>>) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const [key, value] of Object.entries(values)) {
          if (value?.trim()) next.set(key, value);
          else next.delete(key);
        }
        next.delete('page');
        return next;
      },
      { replace: true }
    );
  const [keyword, setKeyword] = useDebouncedParam(params.get('q') ?? '', (q) => setFilters({ q }));
  const [owner, setOwner] = useDebouncedParam(params.get('owner') ?? '', (owner) =>
    setFilters({ owner })
  );
  const clearFilters = () => {
    setKeyword('');
    setOwner('');
    setFilters({ q: '', owner: '', status: '', lifecycle: '', from: '', to: '' });
  };
  const refresh = () => {
    setManualRefresh(true);
    void list.refetch();
  };
  const from = params.get('from');
  const to = params.get('to');
  const detailHref = (session: string) => rebaseAdminHref(monitorPath(params, session), pathname);
  const listRoot = useRef<HTMLDivElement>(null);
  const listReturn = useRef<{ id: string; scroll: number } | null>(null);
  useLayoutEffect(() => {
    if (id || !list.data || !listReturn.current) return;
    const { id: previousId, scroll } = listReturn.current;
    const root = listRoot.current;
    const main = root?.closest('main');
    if (main) main.scrollTop = scroll;
    root
      ?.querySelector<HTMLAnchorElement>(`a[data-session-id="${CSS.escape(previousId)}"]`)
      ?.focus({ preventScroll: true });
    listReturn.current = null;
  }, [id, list.data]);
  const denied = list.error instanceof ApiError && [401, 403, 404].includes(list.error.status);
  const sessions = denied ? [] : (list.data?.sessions ?? []);
  if (id)
    return (
      <ProPageContainer surface="admin">
        <SessionEvents key={tid + id} tid={tid} id={id} />
      </ProPageContainer>
    );
  return (
    <ProPageContainer surface="admin">
      <div className="session-monitor" ref={listRoot}>
        <PageHeader
          title="会话监控"
          description="查看企业内成员与智能体会话的运行状态，打开会话查看逐轮执行过程。"
          actions={
            <RefreshControl
              seconds={15}
              updatedAt={list.dataUpdatedAt || undefined}
              paused={!refreshing}
              failed={Boolean(list.error)}
              refreshing={manualRefresh && list.isFetching}
              onTogglePause={() => setRefreshing((v) => !v)}
              onRefresh={refresh}
            />
          }
        />
        <PagePanel flush aria-busy={list.isLoading} aria-label="会话">
          <TenantListToolbar
            label="会话状态"
            moreFilterCount={[owner, query.status, from || to].filter(Boolean).length}
            value={params.get('lifecycle') ?? ''}
            options={['', 'open', 'archived'].map((value) => ({
              value,
              label: value ? states[value]! : '全部'
            }))}
            onChange={(lifecycle) => setFilters({ lifecycle })}
            search={{
              'aria-label': '搜索会话',
              placeholder: '搜索标题、会话 ID 或请求 ID',
              value: keyword,
              onChange: setKeyword
            }}
            onReset={filtered || keyword || owner ? clearFilters : undefined}
          >
            <Input
              allowClear
              className="session-monitor-owner"
              aria-label="会话所属人"
              placeholder="所属人姓名或邮箱"
              value={owner}
              onChange={(event) => setOwner(event.target.value)}
            />
            <Select
              className="session-monitor-select"
              aria-label="最近运行"
              prefix="最近运行"
              value={params.get('status') ?? ''}
              onChange={(status: string) => setFilters({ status })}
              options={[
                '',
                'idle',
                'pending',
                'running',
                'succeeded',
                'failed',
                'canceled',
                'canceling'
              ].map((value) => ({ value, label: value ? states[value] : '全部' }))}
            />
            <DatePicker.RangePicker
              className="session-monitor-range"
              showTime
              aria-label={`更新时间（${timeZone}）`}
              placeholder={['更新时间起', '更新时间止']}
              value={from && to ? [dayjs(from), dayjs(to)] : null}
              onChange={(range) =>
                setFilters({
                  from: range?.[0]?.toISOString() ?? '',
                  to: range?.[1]?.toISOString() ?? ''
                })
              }
            />
          </TenantListToolbar>
          {list.error && list.data && !denied && (
            <StatusNotice
              as="div"
              tone="error"
              className="session-monitor-notice"
              actions={
                <Button type="text" onClick={refresh}>
                  重试
                </Button>
              }
            >
              刷新失败：{list.error.message}。以下为上次成功读取的会话。
            </StatusNotice>
          )}
          {list.error && (!list.data || denied) ? (
            <ContentState
              tone="error"
              title="会话列表读取失败"
              description={list.error.message}
              actions={<Button onClick={refresh}>重试</Button>}
            />
          ) : list.data && sessions.length === 0 ? (
            filtered ? (
              <ContentState
                title="没有匹配的会话"
                description="调整或清除筛选条件后再查看。"
                actions={<Button onClick={clearFilters}>清除筛选</Button>}
              />
            ) : (
              <ContentState
                title="当前企业暂无会话"
                description="成员或智能体开始对话后，会话会显示在这里。"
              />
            )
          ) : (
            <Table<EnterpriseSession>
              className="governance-directory-table"
              rowKey="id"
              size="middle"
              loading={list.isLoading}
              dataSource={sessions}
              tableLayout="fixed"
              showHeader={!compact}
              pagination={{
                className: 'session-monitor-pagination',
                current: page,
                pageSize: 20,
                total: list.data?.total ?? 0,
                showSizeChanger: false,
                hideOnSinglePage: true,
                showTotal: (total) => `共 ${total} 个会话`,
                onChange: (p) => {
                  const q = new URLSearchParams(params);
                  q.set('page', String(p));
                  setParams(q);
                }
              }}
              rowClassName={() => 'session-monitor-row'}
              onRow={(s) => ({
                onClick: (event) => {
                  const target = event.target as HTMLElement | null;
                  if (
                    event.ctrlKey ||
                    event.metaKey ||
                    event.altKey ||
                    event.shiftKey ||
                    target?.closest('button')
                  )
                    return;
                  const main = listRoot.current?.closest('main');
                  listReturn.current = { id: s.id, scroll: main?.scrollTop ?? 0 };
                  if (main) main.scrollTop = 0;
                  if (!target?.closest('a')) navigate(detailHref(s.id));
                }
              })}
              columns={
                compact
                  ? [
                      {
                        title: '会话',
                        render: (_, s) => (
                          <div className="session-monitor-record">
                            <Link data-session-id={s.id} to={detailHref(s.id)}>
                              {s.title || '未命名会话'}
                            </Link>
                            <span>
                              <Tag variant="filled" color={runTagColor(s.status)}>
                                {states[s.status] ?? s.status}
                              </Tag>
                              {ownerLabel(s)} · {states[s.lifecycle] ?? s.lifecycle}
                            </span>
                            <span>
                              模型请求 {s.requestCount ?? '未返回'} · 更新{' '}
                              {formatFullDateTime(s.updatedAt)}
                            </span>
                          </div>
                        )
                      }
                    ]
                  : [
                      {
                        title: '会话',
                        dataIndex: 'title',
                        render: (_, s) => (
                          <div className="agent-table-name-cell">
                            <MessageSquare size={18} aria-hidden />
                            <div className="agent-catalog-stack">
                              <Link
                                className="session-monitor-title"
                                data-session-id={s.id}
                                to={detailHref(s.id)}
                              >
                                {s.title || '未命名会话'}
                              </Link>
                              <time
                                className="agent-catalog-meta"
                                dateTime={s.updatedAt}
                                title={formatFullDateTime(s.updatedAt)}
                              >
                                更新于 {formatActivityDateTime(s.updatedAt)}
                              </time>
                            </div>
                          </div>
                        )
                      },
                      {
                        title: '所属人',
                        width: '18.75%',
                        render: (_, s) => ownerLabel(s)
                      },
                      {
                        title: '模型请求',
                        dataIndex: 'requestCount',
                        width: '18.25%',
                        render: (count: number | undefined) =>
                          count === undefined ? '未返回' : count + ' 次'
                      },
                      {
                        title: '最近运行',
                        dataIndex: 'status',
                        width: '17%',
                        render: (v: string) => states[v] ?? v
                      },
                      {
                        title: '会话状态',
                        dataIndex: 'lifecycle',
                        width: '17.75%',
                        render: (v: string) => {
                          const tone = v === 'open' ? 'success' : 'default';
                          return (
                            <Tag
                              className="tenant-list-badge"
                              data-tone={tone}
                              variant="filled"
                              color={tone}
                            >
                              {states[v] ?? v}
                            </Tag>
                          );
                        }
                      }
                    ]
              }
            />
          )}
          {sessions.length > 0 && (list.data?.total ?? 0) <= 20 && (
            <div className="session-monitor-count">当前显示 {sessions.length} 条记录</div>
          )}
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}
