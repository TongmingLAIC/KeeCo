import type { MonitorAgentProfile, MonitorRunMetrics } from '@keeco/contracts';
import { Button, QueryState, StatusNotice } from '@keeco/components/basic';
import { monitorDeliveryMs } from './monitorDelivery';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ArrowRight, Bot, CircleAlert, MessageSquare } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type { useMonitorTimeline } from './monitorApi';
import { agentName, duration, finished, modelLabel, percentage, prices } from './monitorFormat';
import { LoadMore, RunBadge } from './MonitorControls';
import { TaskEffort } from './MonitorEffort';
import { Intervals, Legend } from './MonitorOverview';
import { failureSummary, sequence, type Entry } from './MonitorStep';
import './MonitorDetail.css';

function waitingTime(run: MonitorRunMetrics) {
  const waits = run.segments
    ?.filter((s) => s.phase === 'wait')
    .sort((a, b) => a.startMs - b.startMs);
  if (!waits?.length) return;
  let duration = 0,
    end = 0;
  for (const s of waits) {
    const next = Math.max(end, s.startMs + s.elapsedMs);
    duration += next - Math.max(end, s.startMs);
    end = next;
  }
  return duration;
}

function RunDistribution({ run, current }: { run: MonitorRunMetrics; current?: Entry }) {
  const offset = current ? Date.parse(current.step.startedAt) - Date.parse(run.createdAt) : NaN;
  const mark =
    offset >= 0 && offset <= run.elapsedMs && run.elapsedMs > 0
      ? (offset / run.elapsedMs) * 100
      : undefined;
  const phases = [
    ['model', copy('模型'), run.modelWallMs],
    ['tool', copy('工具'), run.toolWallMs],
    ['wait', copy('等待'), waitingTime(run)]
  ] as const;
  return (
    <div className="mon-distribution">
      <div className="mon-bar">
        <div className="mon-inline">
          <h3>{copy('执行分布')}</h3>
          <small>{copy('模型和工具的调用时间可能重叠')}</small>
        </div>
        <Legend />
      </div>
      <div className="mon-gantt">
        <div className="mon-axis">
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <span key={f}>{duration(run.elapsedMs * f)}</span>
          ))}
        </div>
        <div className="mon-lanes">
          {phases.map(([phase, title, ms]) => (
            <div className="mon-lane" key={phase}>
              <span>{title}</span>
              <Intervals run={run} phase={phase} />
              <span>{duration(ms)}</span>
            </div>
          ))}
          {mark !== undefined && current && (
            <div className="mon-cross">
              <span style={{ left: mark + '%' }}>
                <small style={{ transform: 'translateX(-' + mark + '%)' }}>
                  {copy('回复 {{n}}', { n: current.reply! })} · {duration(offset)}
                </small>
              </span>
            </div>
          )}
        </div>
      </div>
      {!run.segments?.length && <small>{copy('没有记录可绘制的时间区间。')}</small>}
    </div>
  );
}

function Tools({ run }: { run: MonitorRunMetrics }) {
  const max = Math.max(1, ...run.tools.map((t) => t.wallMs));
  return (
    <div>
      <h3>{copy('工具耗时')}</h3>
      {run.tools.length ? (
        <table className="mon-tools">
          <thead>
            <tr>
              <th scope="col">{copy('工具')}</th>
              <th scope="col">{copy('次数')}</th>
              <th scope="col">{copy('失败')}</th>
              <th scope="col">{copy('重复读取')}</th>
              <th scope="col">{copy('总耗时')}</th>
            </tr>
          </thead>
          <tbody>
            {run.tools.map((t) => (
              <tr key={t.name}>
                <th scope="row">
                  <span>
                    {t.name}
                    <i>
                      <i style={{ width: (t.wallMs / max) * 100 + '%' }} />
                    </i>
                  </span>
                </th>
                <td>{t.calls}</td>
                <td data-error={t.failed > 0}>{t.failed}</td>
                <td>{t.repeatedReads}</td>
                <td>{duration(t.wallMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>{copy('没有工具调用记录')}</p>
      )}
      {!!run.readCalls && (
        <small>
          {copy('读取')} ·{' '}
          {copy('{{total}} 次，重复 {{repeated}} 次（{{ratio}}）', {
            total: run.readCalls,
            repeated: run.repeatedReads,
            ratio: percentage(run.repeatedReads, run.readCalls)
          })}{' '}
          · {copy('首次成功读取')} · {duration(run.firstReadMs)}
        </small>
      )}
    </div>
  );
}

type AgentHref = (profile: MonitorAgentProfile) => string;

function TaskHeader({
  run,
  usage,
  agentHref
}: {
  run: MonitorRunMetrics;
  usage: boolean;
  agentHref: AgentHref;
}) {
  const location = useLocation();
  const profile = run.agentProfile;
  const start = formatDateTime(run.createdAt);
  const end = formatDateTime(new Date(Date.parse(run.createdAt) + run.elapsedMs).toISOString());
  const delivered = monitorDeliveryMs(run.sessionId, run.runId);
  const stats = [
    [copy('总耗时'), duration(run.elapsedMs)],
    [copy('首次可见回复'), delivered == null ? '—' : duration(delivered)],
    [copy('模型调用'), copy('{{count}} 次', { count: run.modelCalls })],
    [copy('工具调用'), copy('{{count}} 次', { count: run.toolCalls })],
    ...(usage
      ? [
          [copy('Token 用量'), run.tokens?.toLocaleString(interfaceLocale()) ?? copy('未记录')],
          [copy('已计价费用'), run.costs.length ? prices(run.costs) : copy('未计价')]
        ]
      : [])
  ];
  return (
    <>
      <div className="mon-inline mon-title">
        <h2>{run.title}</h2>
        <RunBadge status={run.status} />
      </div>
      <div className="mon-inline mon-meta">
        {profile ? (
          <Link
            className="mon-inline mon-agent-link"
            to={agentHref(profile)}
            state={location.state}
            title={copy('查看该智能体的任务')}
          >
            <Bot size={16} aria-hidden />
            {agentName(profile)}
            <ArrowRight size={14} aria-hidden />
          </Link>
        ) : (
          <span>{agentName(profile)}</span>
        )}
        <time dateTime={run.createdAt}>
          {start}
          {finished(run.status) &&
            ' – ' + (start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end)}
        </time>
        {run.model && <span title={run.model}>{modelLabel(run.model)}</span>}
        <span>
          {copy('任务')}{' '}
          <code title={run.runId}>
            {run.runId.length > 14 ? run.runId.slice(0, 6) + '…' + run.runId.slice(-4) : run.runId}
          </code>
        </span>
        {run.strategy && <span>{run.strategy}</span>}
        {run.version && <span>{run.version}</span>}
      </div>
      <dl className="mon-task-stats">
        {stats.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd
              data-empty={value === '—' || value === copy('未计价') || value === copy('未记录')}
              title={value === '—' ? copy('仅在发送任务的窗口记录首次可见回复时间') : undefined}
            >
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export function MonitorDetail({
  timeline,
  match,
  itemId,
  agentHref,
  trace
}: {
  timeline: ReturnType<typeof useMonitorTimeline>;
  match: boolean;
  itemId: string | null;
  agentHref: AgentHref;
  trace: (id: string | null, stepId?: string) => string;
}) {
  const location = useLocation();
  const { more, pages, error, pending, refreshing } = timeline;
  const run = pages?.[0]?.run;
  const entries = useMemo(() => sequence(pages, run?.runId ?? ''), [pages, run]);
  const replies = entries.filter((e) => e.reply);
  const [inspect, setInspect] = useState<string>();
  const failure =
    run?.status === 'failed' &&
    entries.findLast((e) => e.step.runId === run.runId && e.failed && e.errorCode);
  const current = replies.find((e) => e.step.event?.itemId === (itemId ?? run?.result?.itemId));
  const partial = run?.partial || pages?.some((p) => p.partial);
  const usage = !pages?.some((p) => p.usageVisible === false);
  useEffect(() => {
    if (match && !refreshing && more.available && !more.busy && !more.failed) void more.load();
  }, [match, refreshing, more]);
  return (
    <QueryState
      data={pages}
      isLoading={pending}
      error={error}
      retainDataOnError={false}
      onRetry={() => void timeline.latest()}
      loadingLabel={copy('正在读取时间线')}
      isEmpty={() => false}
    >
      {() =>
        !match || !run || (itemId && !current && !more.available) ? (
          <StatusNotice
            tone="error"
            actions={<Button onClick={() => void timeline.latest()}>{copy('重试')}</Button>}
          >
            {!run && match ? copy('任务详情不可用') : copy('无法匹配这条回复和任务。')}
          </StatusNotice>
        ) : itemId && !current ? (
          <LoadMore more={more} label={copy('加载后续步骤')} />
        ) : (
          <section className="mon-task" aria-label={copy('任务详情')}>
            <TaskHeader run={run} agentHref={agentHref} usage={usage} />
            {partial && (
              <p className="mon-note">{copy('部分任务记录不完整，调用统计可能偏低。')}</p>
            )}
            {failure && failure.errorCode && (
              <Link
                state={location.state}
                className="mon-failure"
                to={trace(null, failure.step.id)}
              >
                <CircleAlert size={16} aria-hidden />
                <span>
                  {copy('最近一次异常')} · {copy('第 {{n}} 步', { n: failure.position })}
                </span>
                <span className="mon-failure-reason">{failureSummary(failure.errorCode)}</span>
                <span>{copy('定位步骤')}</span>
                <ArrowRight size={14} aria-hidden />
              </Link>
            )}
            {run.effort && <TaskEffort effort={run.effort} usage={usage} />}
            <RunDistribution
              run={run}
              current={replies.find((e) => e.key === inspect) ?? current}
            />
            <div className="mon-tables">
              <Tools run={run} />
              <div>
                <div className="mon-inline">
                  <h3>{copy('助手回复')}</h3>
                  <small>{copy('{{count}} 条', { count: replies.length })}</small>
                </div>
                {!replies.length && !more.available && <p>{copy('暂无可定位的助手回复')}</p>}
                {replies.map((e) => (
                  <Link
                    key={e.key}
                    aria-current={current === e ? 'step' : undefined}
                    state={location.state}
                    to={trace(e.step.event!.itemId)}
                    className="mon-reply"
                    onPointerEnter={() => setInspect(e.key)}
                    onPointerLeave={() => setInspect(undefined)}
                    onFocus={() => setInspect(e.key)}
                    onBlur={() => setInspect(undefined)}
                  >
                    <MessageSquare size={16} aria-hidden />
                    <strong>{copy('第 {{n}} 条回复', { n: e.reply! })}</strong>
                    <time dateTime={e.step.startedAt}>
                      {formatDateTime(e.step.startedAt).slice(11)}
                    </time>
                    <span>{copy('第 {{n}} 步', { n: e.position })}</span>
                    <span>{copy('查看执行过程')}</span>
                    <ArrowRight size={16} aria-hidden />
                  </Link>
                ))}
                <LoadMore more={more} label={copy('加载后续步骤')} />
              </div>
            </div>
          </section>
        )
      }
    </QueryState>
  );
}
