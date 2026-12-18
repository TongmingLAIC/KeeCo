import { useAuth } from '@keeco/shared/auth';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { pluginDrawerSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { DataViewButton } from '@keeco/components/advanced/DataViewButton';
import type { MonitorRunMetrics } from '@keeco/contracts';
import { Button, Drawer, IconButton, QueryState, StatusNotice } from '@keeco/components/basic';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  ArrowLeft,
  ArrowUpRight,
  Activity,
  ChartNoAxesCombined,
  ChevronDown,
  ChevronRight,
  LayoutDashboard,
  ListTree,
  RefreshCw,
  ScanSearch,
  Settings2
} from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useMonitorPerformance, useMonitorTimeline, type MonitorDays } from './monitorApi';
import { agentKey, agentOptions, sessionHref, shortTime } from './monitorFormat';
import { LoadMore } from './MonitorControls';
import { Diagnostics, Trends } from './MonitorInsights';
import { TimelineBody, isMonitorReply } from './MonitorTimeline';
import { combineReports, type Dimension } from './monitorMetrics';
import { MonitorOverview } from './MonitorOverview';
import { MonitorDetail } from './MonitorDetail';
import { MonitorFilters, monitorPeriod } from './MonitorFilters';
import './MonitorPanel.css';
import './MonitorWorkspace.css';

const views = {
  overview: [LayoutDashboard, '任务概览'],
  diagnostics: [ScanSearch, '效率诊断'],
  comparison: [ChartNoAxesCombined, '对比趋势']
} as const;
const filters = [
  'failed',
  'approval',
  'decision',
  'decision-fallback',
  'tool',
  'model',
  'retry',
  'other',
  'read',
  'wait',
  'tool-failed',
  'model-failed',
  'repeat'
] as const;
type View = keyof typeof views;
const home = {
  calls: null,
  runId: null,
  sessionId: null,
  itemId: null,
  stage: null,
  signal: null,
  stepId: null
};

function useMonitorRoute() {
  const location = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(location.search);
  const link = (values: Record<string, string | null>) =>
    capabilityHref(params, values, location.pathname);
  const go = (values: Record<string, string | null>, replace = false) =>
    navigate(link(values), { state: location.state, replace });
  const view =
    (Object.keys(views) as View[]).find((v) => v === params.get('monitorView')) ?? 'overview';
  return { state: location.state, params, link, go, view };
}

export default function MonitorPanel({ scopeKey }: { scopeKey: string }) {
  useInterfaceLanguage();
  return <MonitorContent key={scopeKey} scopeKey={scopeKey} />;
}

function MonitorNavigation({
  filters,
  polling,
  history
}: {
  filters?: ReactNode;
  polling?: boolean;
  history?: boolean;
}) {
  const { user } = useAuth();
  const [settings, showSettings] = useState(false);
  const mobile = useMobileForm();
  const { link, view, state } = useMonitorRoute();
  return (
    <div className="mon-tabs">
      {!mobile && (
        <div className="mon-inline mon-brand">
          <Link
            aria-label={copy('返回插件')}
            to={link({ ...home, monitorView: 'about' })}
            state={state}
          >
            <ArrowLeft size={20} aria-hidden />
          </Link>
          <img alt="" src={new URL('../icon.svg', import.meta.url).href} width="36" height="36" />
          KeeCo Monitor
        </div>
      )}
      <nav aria-label={copy('监测视图')}>
        {(Object.keys(views) as View[]).map((key) => {
          const [Icon, label] = views[key];
          return (
            <SidebarLink
              key={key}
              aria-current={view === key ? 'page' : undefined}
              to={link({ ...home, monitorView: key === 'overview' ? null : key })}
              state={state}
            >
              <Icon size={17} aria-hidden />
              {copy(label)}
            </SidebarLink>
          );
        })}
      </nav>
      <nav aria-label={copy('插件设置')}>
        {filters}
        <Button type="text" aria-label={copy('插件设置')} onClick={() => showSettings(true)}>
          <Settings2 size={17} aria-hidden />
          <span>{copy('插件设置')}</span>
        </Button>
        <Drawer
          classNames={pluginDrawerSlots}
          title={copy('插件设置')}
          open={settings}
          onClose={() => showSettings(false)}
          destroyOnHidden
          rootClassName="monitor-overlay"
          overlaySize="standard"
          footer={
            <div className="mon-bar">
              <Link to={link({ panel: 'settings' })} state={state}>
                {copy('返回详情')}
              </Link>
              <Button type="primary" onClick={() => showSettings(false)}>
                {copy('完成')}
              </Button>
            </div>
          }
        >
          <div className="monitor-settings">
            <p>KeeCo Monitor · {copy('当前账号')}</p>
            <dl>
              <dt>{copy('插件状态')}</dt>
              <dd>{copy('已启用')}</dd>
              {isLocalOwner(user) && (
                <>
                  <dt>{copy('工作区')}</dt>
                  <dd>{copy('个人空间')}</dd>
                </>
              )}
              <dt>{copy('统计范围')}</dt>
              <dd>{copy('本人可见任务')}</dd>
              {polling !== undefined && (
                <>
                  <dt>{copy('自动刷新')}</dt>
                  <dd>
                    {copy(polling ? '每 15 秒自动刷新' : history ? '加载历史任务时暂停' : '已暂停')}
                  </dd>
                </>
              )}
            </dl>
            <StatusNotice tone="info">
              {copy(
                '任务概览仅统计你可读取的本人任务。完整记录不可用时，回复入口只展示会话中可见的事件。查看费用需要本人用量权限。'
              )}
            </StatusNotice>
            <Link to={link({ panel: 'settings' })} state={state}>
              {copy('管理插件')}
            </Link>
          </div>
        </Drawer>
      </nav>
    </div>
  );
}

function MonitorContent({ scopeKey }: { scopeKey: string }) {
  const { params, go, view } = useMonitorRoute();
  const panel = useRef<HTMLElement>(null);
  const runId = params.get('runId'),
    sessionId = params.get('sessionId'),
    itemId = params.get('itemId');
  const [fromDashboard, setFromDashboard] = useState(false);
  const drill = runId !== null || itemId !== null;
  const stage = params.get('stage');
  useLayoutEffect(() => {
    panel.current?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
  }, [view, runId, stage]);
  const navigate = useNavigate();
  const mobile = useMobileForm();
  const { chrome, hoisted } = useMobilePageChrome(
    {
      title: (
        <span className="mon-inline">
          <img alt="" src={new URL('../icon.svg', import.meta.url).href} width="24" height="24" />
          KeeCo Monitor
        </span>
      ),
      back: { onBack: () => (drill ? go(home) : navigate('/market/plugins')) }
    },
    mobile
  );
  function open(run: MonitorRunMetrics, stage: 'detail' | 'trace', signal?: string) {
    setFromDashboard(true);
    go({ runId: run.runId, sessionId: run.sessionId, itemId: null, stage, signal: signal ?? null });
  }
  return (
    <section
      ref={panel}
      className="keeco-monitor"
      data-standalone={!mobile || undefined}
      aria-label={copy('任务执行监测')}
    >
      {chrome}
      {drill && !mobile && <MonitorNavigation />}
      {(!drill || fromDashboard) && (
        <div hidden={drill}>
          <Dashboard scopeKey={scopeKey} open={open} visible={!drill} hoisted={hoisted} />
        </div>
      )}
      {drill &&
        (runId && /^[A-Za-z0-9_-]{1,64}$/.test(runId) && sessionId && itemId !== '' ? (
          <RunPage
            key={JSON.stringify([runId, sessionId])}
            {...{ runId, sessionId, itemId, scopeKey }}
          />
        ) : (
          <StatusNotice
            tone="error"
            actions={<Button onClick={() => go(home)}>{copy('任务概览')}</Button>}
          >
            {copy('无法匹配这条回复和任务。')}
          </StatusNotice>
        ))}
    </section>
  );
}

function RunPage({
  scopeKey,
  runId,
  sessionId,
  itemId
}: {
  scopeKey: string;
  runId: string;
  sessionId: string;
  itemId: string | null;
}) {
  const { params, view, link, go, state } = useMonitorRoute();
  const timeline = useMonitorTimeline(scopeKey, runId, true, sessionId, itemId);
  const limited = !!timeline.pages?.[0]?.conversationOnly;
  const detail = !limited && params.get('stage') === 'detail';
  const match =
    !timeline.error &&
    !!timeline.pages?.length &&
    timeline.pages.every(
      (p) =>
        p.runId === runId &&
        p.sessionId === sessionId &&
        (!p.run || (p.run.runId === runId && p.run.sessionId === sessionId))
    );
  const target =
    match &&
    (!itemId ||
      timeline.pages?.some((page) =>
        page.steps.some((step) => step.event?.itemId === itemId && isMonitorReply(step, runId))
      ));
  const result = timeline.pages?.[0]?.run?.result;
  const replyId = itemId ?? (result?.process.runId === runId ? result.itemId : undefined);
  const trace = (id: string | null, stepId?: string) =>
    link({ stage: 'trace', itemId: id, signal: null, stepId: stepId ?? null });
  const signal = params.get('signal');
  const stepId = params.get('stepId') ?? undefined;
  const { more, refreshing } = timeline;
  useEffect(() => {
    if (
      match &&
      !detail &&
      !limited &&
      (stepId || signal || (target && itemId)) &&
      !refreshing &&
      more.available &&
      !more.busy &&
      !more.failed
    )
      void more.load();
  }, [match, detail, stepId, signal, target, itemId, limited, refreshing, more]);
  return (
    <>
      <header className="mon-bar mon-route">
        <div className="mon-inline">
          <Link
            to={link(home)}
            state={state}
            aria-label={copy('返回{{view}}', { view: copy(views[view][1]) })}
          >
            <ArrowLeft size={16} aria-hidden />
            {copy(views[view][1])}
          </Link>
          {!detail && (
            <span className="mon-inline mon-crumb">
              <ChevronRight aria-hidden size={14} />
              {copy('执行轨迹')}
            </span>
          )}
        </div>
        {target && (
          <div className="mon-inline">
            {detail ? (
              <>
                <Link className="mon-link" to={sessionHref(sessionId, replyId)}>
                  <ArrowUpRight size={16} aria-hidden />
                  {copy('打开会话')}
                </Link>
                <Link className="mon-link mon-solid" state={state} to={trace(itemId)}>
                  <ListTree size={16} aria-hidden />
                  {copy('完整时间线')}
                </Link>
              </>
            ) : (
              <>
                {!limited && (
                  <Link
                    className="mon-link"
                    state={state}
                    to={link({ stage: 'detail', signal: null, stepId: null })}
                  >
                    <ListTree size={16} aria-hidden />
                    {copy('任务详情')}
                  </Link>
                )}
                <Link className="mon-link mon-solid" to={sessionHref(sessionId, replyId)}>
                  <ArrowUpRight size={16} aria-hidden />
                  {copy('返回会话')}
                </Link>
              </>
            )}
          </div>
        )}
      </header>
      {limited && target && (
        <StatusNotice role="status">
          {copy('这里只显示原回复所在的会话事件。当前无法查看完整执行记录和用量。')}
        </StatusNotice>
      )}
      {detail ? (
        <MonitorDetail
          timeline={timeline}
          match={match}
          itemId={itemId}
          trace={trace}
          agentHref={(profile) =>
            link({ ...home, monitorView: null, monitorAgent: agentKey(profile) })
          }
        />
      ) : (
        <TimelineBody
          {...{ scopeKey, runId, sessionId, itemId, timeline }}
          initialStepId={stepId}
          initialFilter={filters.find((x) => x === params.get('signal'))}
          onReplyChange={(id) => {
            if (itemId !== id) go({ itemId: id, signal: null, stepId: null }, true);
          }}
          onDetail={limited ? undefined : () => go({ stage: 'detail', signal: null, stepId: null })}
          onDiagnostic={() => go({ ...home, monitorView: 'diagnostics' })}
        />
      )}
    </>
  );
}

function Dashboard({
  scopeKey,
  open,
  visible,
  hoisted
}: {
  scopeKey: string;
  visible: boolean;
  hoisted: boolean;
  open: (run: MonitorRunMetrics, stage: 'detail' | 'trace', filter?: string) => void;
}) {
  const { params, view, go } = useMonitorRoute();
  const days: MonitorDays = params.get('days') === '1' ? 1 : params.get('days') === '30' ? 30 : 7;
  const [live, setLive] = useState(true);
  const report = useMonitorPerformance(scopeKey, days, live, visible);
  const agent = params.get('monitorAgent');
  const calls = params.get('calls');
  const all = useMemo(() => combineReports(report.pages), [report.pages]);
  const agents = agentOptions(report.error ? [] : (all?.runs ?? []));
  const data = useMemo(
    () => (agent ? combineReports(report.pages, agent) : all),
    [agent, all, report.pages]
  );
  const scopeLabel = agent ? (agents.get(agent)?.label ?? copy('所选智能体')) : copy('全部智能体');
  const history = (report.pages?.length ?? 0) > 1 || report.more.failed;
  const polling = live && !history && !report.error;
  const onTrace = (run: MonitorRunMetrics, filter?: string) => open(run, 'trace', filter);
  const [filterOpen, setFilterOpen] = useState(false);
  const [dimension, setDimension] = useState<Dimension>('period');
  const mobile = useMobileForm();
  const filters = (
    <Button
      presentation="secondary-surface"
      className="monitor-filter"
      variant="outlined"
      aria-haspopup="dialog"
      aria-label={copy('筛选任务') + ' · ' + scopeLabel + ' · ' + monitorPeriod(days)}
      onClick={() => setFilterOpen(true)}
    >
      <span>{scopeLabel}</span> · {monitorPeriod(days)} <ChevronDown size={14} aria-hidden />
    </Button>
  );
  const manage = view === 'overview' && (
    <Link
      className="mon-inline mon-manage"
      to={capabilityHref(
        new URLSearchParams(),
        { plugin: '@keeco/plugins/system-one' },
        '/market/plugins'
      )}
    >
      {copy('管理 System One')}
      <ArrowUpRight size={14} aria-hidden />
    </Link>
  );
  return (
    <>
      {!mobile && <MonitorNavigation filters={filters} polling={polling} history={history} />}
      {filterOpen && (
        <MonitorFilters
          days={days}
          close={() => setFilterOpen(false)}
          range={{
            agent,
            agents,
            apply: (value: string | null, period: MonitorDays) =>
              go({ monitorAgent: value, days: String(period) }, true)
          }}
        />
      )}
      <header className="mon-bar mon-head">
        {!hoisted && <h1>{mobile ? 'KeeCo Monitor' : copy(views[view][1])}</h1>}
        <div className="mon-inline mon-refresh">
          {!hoisted && manage}
          <DataViewButton
            kind="summary"
            role="switch"
            aria-label={copy('自动刷新')}
            aria-checked={polling}
            className="mon-poll"
            title={history ? copy('返回最新任务并自动刷新') : copy('每 15 秒自动刷新')}
            disabled={!!report.error || report.more.busy}
            onClick={() => {
              setLive(!polling);
              if (history) void report.latest();
            }}
          >
            <i />
            {history ? copy('返回最新任务并自动刷新') : polling ? copy('自动刷新') : copy('已暂停')}
            {data && !report.error && !history && (
              <time dateTime={data.generatedAt}>· {shortTime(data.generatedAt)}</time>
            )}
          </DataViewButton>
          <IconButton
            label={copy('刷新')}
            loading={report.refreshing}
            disabled={report.more.busy}
            onClick={() => void report.refresh()}
            icon={<RefreshCw size={16} />}
          />
          {mobile && filters}
        </div>
      </header>
      {mobile && <MonitorNavigation />}
      <QueryState
        isLoading={report.pending}
        loadingLabel={copy('正在读取运行数据')}
        data={data}
        error={report.error}
        retainDataOnError={false}
        onRetry={() => void report.latest()}
        isEmpty={() => !all?.runs.length && !agent}
        empty={
          <div role="status" className="monitor-blank">
            <Activity aria-hidden size={26} />
            <h2>{copy('这段时间还没有任务记录')}</h2>
            <p>{copy('切换智能体或扩大时间范围后再查看。')}</p>
            {days < 30 ? (
              <Button type="primary" onClick={() => go({ monitorAgent: null, days: '30' }, true)}>
                {copy('查看近 30 天的全部任务')}
              </Button>
            ) : (
              <Button type="primary" onClick={() => setFilterOpen(true)}>
                {copy('调整筛选')}
              </Button>
            )}
          </div>
        }
      >
        {(data) => (
          <>
            {agent && !data.runs.length ? (
              <div className="monitor-blank" role="status">
                {copy('已加载的任务中没有该智能体的记录')}
                <Button type="link" onClick={() => go({ monitorAgent: null, days: null }, true)}>
                  {copy('清除筛选')}
                </Button>
              </div>
            ) : view === 'overview' ? (
              <MonitorOverview
                key={JSON.stringify([days, agent, calls])}
                report={data}
                callFilter={calls === 'model' || calls === 'tool' ? calls : undefined}
                clearCallFilter={() => go({ calls: null }, true)}
                onOpen={(run, filter) => (filter ? onTrace(run, filter) : open(run, 'detail'))}
              />
            ) : view === 'diagnostics' ? (
              <Diagnostics report={data} onTrace={onTrace} />
            ) : (
              <Trends
                report={data}
                onTrace={onTrace}
                days={days}
                selected={dimension}
                onCompare={(next, period) => {
                  setDimension(next);
                  if (period !== days) go({ days: String(period) }, true);
                }}
              />
            )}
            {(data.truncated ||
              data.summary.partial ||
              data.usageVisible === false ||
              report.more.available) && (
              <div className="mon-bar mon-note" role="status">
                <span>
                  {[
                    data.truncated &&
                      copy('仅统计最近 {{limit}} 项任务。', { limit: all?.runs.length ?? 0 }),
                    data.summary.partial && copy('部分任务记录不完整，调用统计可能偏低。'),
                    data.usageVisible === false && copy('当前没有查看本人用量的权限。')
                  ]
                    .filter(Boolean)
                    .join(' ')}
                </span>
                <LoadMore more={report.more} label={copy('加载更早任务')} />
              </div>
            )}
          </>
        )}
      </QueryState>
      {hoisted && manage}
    </>
  );
}
