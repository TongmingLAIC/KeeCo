import { DataViewButton } from '@keeco/components/advanced/DataViewButton';
import type { MonitorRunMetrics } from '@keeco/contracts';
import { Button, Dropdown, IconButton, QueryState, StatusNotice } from '@keeco/components/basic';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  CalendarDays,
  ChartNoAxesCombined,
  ChevronDown,
  ChevronRight,
  LayoutDashboard,
  ListTree,
  RefreshCw,
  ScanSearch,
  Settings2
} from 'lucide-react';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { CatalogRuntimeSidebar } from '@keeco/shared/pluginUI/catalogDetail';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useMonitorPerformance, useMonitorTimeline, type MonitorDays } from './monitorApi';
import { agentKey, agentOptions, sessionHref, shortTime } from './monitorFormat';
import { LoadMore } from './MonitorControls';
import { Diagnostics, Trends } from './MonitorInsights';
import { TimelineBody, isMonitorReply } from './MonitorTimeline';
import { combineReports } from './monitorMetrics';
import { MonitorOverview } from './MonitorOverview';
import { MonitorDetail } from './MonitorDetail';
import './MonitorPanel.css';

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

function MonitorNavigation({ sidebar }: { sidebar?: boolean }) {
  const { link, view, state } = useMonitorRoute();
  return (
    <div className={sidebar ? 'mon-side' : 'mon-tabs'}>
      {sidebar && (
        <h2>
          <img alt="" src={new URL('../icon.svg', import.meta.url).href} width="28" height="28" />
          KeeCo Monitor
        </h2>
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
        <SidebarLink aria-label={copy('插件设置')} to={link({ panel: 'settings' })} state={state}>
          <Settings2 size={17} aria-hidden />
          <span>{copy('插件设置')}</span>
        </SidebarLink>
        {sidebar && (
          <SidebarLink to="/market/plugins">
            <ArrowLeft size={17} aria-hidden />
            {copy('返回插件')}
          </SidebarLink>
        )}
      </nav>
    </div>
  );
}

function MonitorContent({ scopeKey }: { scopeKey: string }) {
  const { params, go, view } = useMonitorRoute();
  const panel = useRef<HTMLElement>(null);
  const sidebar = useContext(CatalogRuntimeSidebar);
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
    <section ref={panel} className="keeco-monitor" aria-label={copy('任务执行监测')}>
      {chrome}
      {sidebar && createPortal(<MonitorNavigation sidebar />, sidebar)}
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
  const sidebar = useContext(CatalogRuntimeSidebar);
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
            aria-label={sidebar ? copy('返回{{view}}', { view: copy(views[view][1]) }) : undefined}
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
  const sidebar = useContext(CatalogRuntimeSidebar);
  const days: MonitorDays = params.get('days') === '1' ? 1 : params.get('days') === '30' ? 30 : 7;
  const [live, setLive] = useState(true);
  const report = useMonitorPerformance(scopeKey, days, live, visible);
  const agent = params.get('monitorAgent');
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
  const periods = { 1: copy('近 1 天'), 7: copy('近 7 天'), 30: copy('近 30 天') };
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
      <header className="mon-bar mon-head">
        {!hoisted && (
          <div className="mon-inline">
            {!sidebar && (
              <img
                alt=""
                src={new URL('../icon.svg', import.meta.url).href}
                width="28"
                height="28"
              />
            )}
            <h1>{sidebar ? copy(views[view][1]) : 'KeeCo Monitor'}</h1>
          </div>
        )}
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
          {(agent || agents.size > 0) && (
            <Dropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{
                selectable: true,
                selectedKeys: [agent || 'all'],
                style: { maxHeight: '55dvh', overflowY: 'auto', maxWidth: 'min(360px, 90vw)' },
                items: [
                  { key: 'all', label: copy('全部智能体') },
                  ...Array.from(agents, ([key, { label, count }]) => ({
                    key,
                    label: (
                      <span className="mon-agent-option">
                        <span title={label}>{label}</span>
                        <span>{count}</span>
                      </span>
                    )
                  }))
                ],
                onClick: ({ key }) => go({ monitorAgent: key === 'all' ? null : key }, true)
              }}
            >
              <DataViewButton
                kind="picker"
                className="mon-agent-filter"
                aria-label={copy('筛选智能体') + ' · ' + scopeLabel}
                icon={<Bot size={16} />}
                title={scopeLabel}
              >
                <span title={scopeLabel}>{scopeLabel}</span>
                <ChevronDown size={14} aria-hidden />
              </DataViewButton>
            </Dropdown>
          )}
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              selectable: true,
              selectedKeys: [String(days)],
              items: Object.entries(periods).map(([key, label]) => ({ key, label })),
              onClick: ({ key }) => go({ days: key }, true)
            }}
          >
            <DataViewButton kind="picker" className="mon-range" aria-label={copy('统计范围')}>
              <CalendarDays size={15} aria-hidden />
              {periods[days]}
              <ChevronDown size={14} aria-hidden />
            </DataViewButton>
          </Dropdown>
        </div>
      </header>
      {!sidebar && <MonitorNavigation />}
      <QueryState
        isLoading={report.pending}
        loadingLabel={copy('正在读取运行数据')}
        data={data}
        error={report.error}
        retainDataOnError={false}
        onRetry={() => void report.latest()}
        isEmpty={() => !all?.runs.length && !agent}
        emptyDescription={copy('这段时间还没有任务记录')}
      >
        {(data) => (
          <>
            {agent && !data.runs.length ? (
              <div className="mon-empty" role="status">
                {copy('已加载的任务中没有该智能体的记录')}
                <Button type="link" onClick={() => go({ monitorAgent: null }, true)}>
                  {copy('全部智能体')}
                </Button>
              </div>
            ) : view === 'overview' ? (
              <MonitorOverview
                key={JSON.stringify([days, agent])}
                report={data}
                onOpen={(run, filter) => (filter ? onTrace(run, filter) : open(run, 'detail'))}
              />
            ) : view === 'diagnostics' ? (
              <Diagnostics report={data} onTrace={onTrace} />
            ) : (
              <Trends report={data} onTrace={onTrace} days={days} />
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
