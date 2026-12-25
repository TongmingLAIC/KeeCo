import { DataViewButton } from '@keeco/components/advanced/DataViewButton';
import type { MonitorDiagnostic, MonitorPerformance, MonitorRunMetrics } from '@keeco/contracts';
import { Button, CopyableText, Dropdown, ListItemButton, Tooltip } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  ArrowRight,
  Bot,
  CircleAlert,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock3,
  Copy,
  Cpu,
  Info,
  Layers,
  ListRestart,
  PackageCheck,
  SlidersHorizontal,
  Timer,
  Wrench,
  CalendarDays,
  Workflow,
  GitBranch,
  ChevronDown
} from 'lucide-react';
import { Fragment, useMemo, useRef, useState } from 'react';
import { MonitorFilters } from './MonitorFilters';
import type { MonitorDays } from './monitorApi';
import { RunBadge } from './MonitorControls';
import {
  agentName,
  agentOptions,
  duration,
  modelLabel,
  percentage,
  prices,
  shortTime
} from './monitorFormat';
import { resultLabel } from './MonitorEffort';
import { compareRuns, periodCounts, recordedTokens, type Dimension } from './monitorMetrics';
import './MonitorInsights.css';

type TraceFilter = 'tool-failed' | 'model-failed' | 'other' | 'read' | 'repeat' | 'tool';
type InsightProps = {
  report: MonitorPerformance;
  days?: 1 | 7 | 30;
  onTrace: (run: MonitorRunMetrics, filter?: TraceFilter) => void;
};
type Code = MonitorDiagnostic['code'];
const signals = {
  failures: {
    label: '工具失败',
    title: '先检查这项失败',
    icon: CircleX,
    color: 'danger',
    filter: 'tool-failed',
    hint: '打开失败步骤，核对错误代码和相关审批记录。'
  },
  'model-failures': {
    label: '模型失败',
    title: '先检查模型请求',
    icon: Cpu,
    color: 'violet',
    filter: 'model-failed',
    hint: '查看模型请求的错误代码和重试记录。'
  },
  'no-progress': {
    label: '连续重复或失败',
    title: '检查连续调用',
    icon: ListRestart,
    color: 'orange',
    filter: 'tool',
    hint: '对照相邻的工具调用，检查是否反复执行相同操作。'
  },
  repeat: {
    label: '重复读取',
    title: '检查重复读取',
    icon: Copy,
    color: 'accent',
    filter: 'repeat',
    hint: '对照读取步骤，检查哪些操作可以复用已有结果。'
  },
  'long-wait': {
    label: '其他耗时过长',
    title: '检查其他环节',
    icon: Clock3,
    color: 'orange',
    filter: 'other',
    hint: '检查模型和工具调用以外的环节，包括排队、上下文准备和审批。'
  },
  'slow-read': {
    label: '首读过慢',
    title: '检查首次读取',
    icon: Timer,
    color: 'accent',
    filter: 'read',
    hint: '对照首次成功读取之前的时间线，查看准备和等待耗时。'
  },
  parallel: {
    label: '工具并行重叠',
    title: '工具同时执行',
    icon: Layers,
    color: 'violet',
    filter: 'tool',
    hint: '并行时段内多个工具同时运行。各工具耗时相加可能超过任务总耗时。'
  }
} as const satisfies Record<
  Code,
  {
    label: string;
    title: string;
    icon: typeof CircleX;
    color: string;
    filter: TraceFilter;
    hint: string;
  }
>;
const codes = Object.keys(signals) as Code[];

function observed({ code, value }: MonitorDiagnostic) {
  switch (code) {
    case 'failures':
      return copy('工具失败 {{count}} 次', { count: value });
    case 'model-failures':
      return copy('模型请求失败 {{count}} 次', { count: value });
    case 'repeat':
      return copy('重复读取 {{count}} 次', { count: value });
    case 'no-progress':
      return copy('连续重复或失败 {{count}} 次', { count: value });
    case 'slow-read':
      return copy('首次成功读取耗时 {{time}}', { time: duration(value) });
    case 'long-wait':
      return copy('调用以外耗时 {{time}}', { time: duration(value) });
    case 'parallel':
      return copy('并行重叠 {{time}}', { time: duration(value) });
  }
}

type Finding = { run: MonitorRunMetrics; signal: MonitorDiagnostic };

function Operation({ run, signal }: Finding) {
  const { code } = signal;
  if (code === 'model-failures')
    return run.model ? (
      <Tooltip title={<span className="mi-tooltip-id">{run.model}</span>}>
        <span className="mi-truncate" tabIndex={0}>
          {modelLabel(run.model)}
        </span>
      </Tooltip>
    ) : (
      copy('模型请求')
    );
  if (code === 'long-wait') return copy('其他环节');
  if (code === 'slow-read') return copy('首次成功读取');
  if (code === 'no-progress' || code === 'parallel') return copy('工具调用');
  const count = code === 'repeat' ? 'repeatedReads' : 'failed';
  const tools = run.tools.filter((t) => t[count] > 0).sort((a, b) => b[count] - a[count]);
  if (!tools.length) return copy('工具调用');
  const full = tools.map((t) => t.name + ' × ' + t[count]).join(' · ');
  return (
    <Tooltip title={<span className="mi-tooltip-id">{full}</span>}>
      <span className="mi-operation" tabIndex={tools.length > 1 ? 0 : undefined} aria-label={full}>
        <code className="mi-truncate">{tools[0]!.name}</code>
        {tools.length > 1 && <span>+{tools.length - 1}</span>}
      </span>
    </Tooltip>
  );
}

function Partial() {
  return (
    <Tooltip title={copy('记录不完整')}>
      <CircleAlert className="mi-partial" role="img" aria-label={copy('记录不完整')} size={14} />
    </Tooltip>
  );
}

function Priority({ finding, onTrace }: { finding: Finding; onTrace: InsightProps['onTrace'] }) {
  const { run, signal } = finding;
  const { title, hint, filter, color, icon: Icon } = signals[signal.code];
  const failure = filter === 'tool-failed' || filter === 'model-failed';
  return (
    <aside className="mi-priority" data-tone={color}>
      <header>
        <Icon size={17} aria-hidden />
        <h4>{copy(title)}</h4>
        <RunBadge status={run.status} />
      </header>
      <strong className="mi-truncate" title={run.title}>
        {run.title || copy('未命名会话')}
      </strong>
      <div className="mi-evidence">
        <span className="mi-truncate" title={agentName(run.agentProfile)}>
          {agentName(run.agentProfile)}
        </span>
        <Operation {...finding} />
        <span>{observed(signal)}</span>
      </div>
      <p>{copy(hint)}</p>
      <footer>
        <DataViewButton kind="primary" onClick={() => onTrace(run, filter)}>
          {failure ? copy('查看失败步骤') : copy('查看相关步骤')}
          <ArrowRight size={15} aria-hidden />
        </DataViewButton>
        <time dateTime={run.createdAt}>{shortTime(run.createdAt)}</time>
      </footer>
    </aside>
  );
}

function MoreIssues({ finding, onTrace }: { finding: Finding; onTrace: InsightProps['onTrace'] }) {
  const { run, signal } = finding;
  const others = run.diagnostics?.filter((d) => d.code !== signal.code);
  if (!others?.length) return null;
  return (
    <Dropdown
      trigger={['click']}
      menu={{
        items: others.map((d) => ({
          key: d.code,
          label: observed(d),
          onClick: () => onTrace(run, signals[d.code].filter)
        }))
      }}
    >
      <DataViewButton
        kind="count"
        size="small"
        aria-label={copy('查看其他诊断项') + ' · ' + run.title}
      >
        +{others.length}
      </DataViewButton>
    </Dropdown>
  );
}

export function Diagnostics({ report, onTrace }: InsightProps) {
  const [selected, setSelected] = useState<Code | 'all'>('all');
  const { runs } = report;
  const counts = codes
    .map((code) => ({
      code,
      count: runs.filter((r) => r.diagnostics?.some((s) => s.code === code)).length
    }))
    .filter((d) => d.count > 0);
  const distribution = [...counts].sort((a, b) => b.count - a.count).slice(0, 4);
  const findings = runs.flatMap((run) => {
    const signal =
      selected === 'all'
        ? codes.map((code) => run.diagnostics?.find((s) => s.code === code)).find(Boolean)
        : run.diagnostics?.find((s) => s.code === selected);
    return signal ? [{ run, signal }] : [];
  });
  const failures = findings.filter(
    (f) => f.signal.code === 'failures' || f.signal.code === 'model-failures'
  );
  const first =
    failures.find((f) => f.run.status === 'failed') ??
    failures[0] ??
    findings.find((f) => f.run.status === 'failed') ??
    findings[0];
  const quick = counts.slice(0, 3).map((d) => d.code);
  if (selected !== 'all' && !quick.includes(selected)) quick.splice(2, 1, selected);
  if (!counts.length && selected === 'all')
    return (
      <section className="mi-section">
        <div className="mi-empty" role="status">
          <CircleCheck size={21} aria-hidden />
          {copy('当前样本没有匹配的诊断记录。')}
        </div>
      </section>
    );
  return (
    <section className="mi-section">
      <div className="mi-diagnostics">
        <section>
          <header className="mi-heading">
            <h3>{copy('受影响任务')}</h3>
            <span>{copy('单项任务可能出现多个问题')}</span>
          </header>
          {distribution.map(({ code, count }) => {
            const { label, icon: Icon, color } = signals[code];
            return (
              <ListItemButton
                variant="row"
                key={code}
                data-tone={color}
                className="mi-distribution"
                aria-pressed={selected === code}
                onClick={() => setSelected(selected === code ? 'all' : code)}
              >
                <span className="mi-bar">
                  <Icon size={17} aria-hidden />
                  <span>{copy(label)}</span>
                  <span className="mi-track" aria-hidden>
                    <span style={{ width: (count / runs.length) * 100 + '%' }} />
                  </span>
                  <span>{copy('{{count}} 项任务', { count })}</span>
                </span>
              </ListItemButton>
            );
          })}
        </section>
        {first && <Priority finding={first} onTrace={onTrace} />}
      </div>
      <header className="mi-heading">
        <h3>{copy('需关注的任务')}</h3>
        <span role="status">
          {copy('{{count}} 项 / 已加载 {{loaded}} 项', {
            count: findings.length,
            loaded: runs.length
          })}
        </span>
        <div className="mi-tabs" role="group" aria-label={copy('筛选诊断项')}>
          <DataViewButton
            kind="filter"
            aria-pressed={selected === 'all'}
            onClick={() => setSelected('all')}
          >
            {copy('全部')}
          </DataViewButton>
          {quick.map((code) => (
            <DataViewButton
              kind="filter"
              key={code}
              aria-pressed={selected === code}
              onClick={() => setSelected(code)}
            >
              {copy(signals[code].label)}
            </DataViewButton>
          ))}
          {counts.length > quick.length && (
            <Dropdown
              trigger={['click']}
              menu={{
                selectedKeys: [selected],
                items: [
                  { key: 'all', label: copy('全部') },
                  ...counts.map(({ code, count }) => ({
                    key: code,
                    label: copy(signals[code].label) + ' · ' + count
                  }))
                ],
                onClick: ({ key }) => setSelected(key as Code | 'all')
              }}
            >
              <DataViewButton kind="picker" icon={<SlidersHorizontal size={15} aria-hidden />}>
                {copy('筛选')}
              </DataViewButton>
            </Dropdown>
          )}
        </div>
      </header>
      {!findings.length ? (
        <p className="mi-empty" role="status">
          {copy('当前样本没有匹配的诊断记录。')}
        </p>
      ) : (
        <table className="mi-table mi-issues" aria-label={copy('需关注的任务')}>
          <thead>
            <tr>
              {['任务', '诊断类型', '关联操作', '观察到的情况', '任务状态', ''].map((l) => (
                <th key={l} scope="col">
                  {l && copy(l)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {findings.map(({ run, signal }) => {
              const { label, color, filter, icon: Icon } = signals[signal.code];
              const go = () => onTrace(run, filter);
              const name = run.title || copy('未命名会话');
              return (
                <tr
                  key={run.runId}
                  onClick={(e) => {
                    if (
                      e.currentTarget.contains(e.target as Node) &&
                      !(e.target as Element).closest('button')
                    )
                      go();
                  }}
                >
                  <th scope="row">
                    <div className="mi-task">
                      <span title={name} className="mi-truncate">
                        {name}
                      </span>
                      {run.partial && <Partial />}
                    </div>
                    <div className="mi-attribution">
                      <span className="mi-truncate" title={agentName(run.agentProfile)}>
                        {agentName(run.agentProfile)}
                      </span>
                      <time dateTime={run.createdAt}>{shortTime(run.createdAt)}</time>
                    </div>
                  </th>
                  <td>
                    <span className="mi-signal" data-tone={color}>
                      <Icon size={15} aria-hidden />
                      {copy(label)}
                      <MoreIssues finding={{ run, signal }} onTrace={onTrace} />
                    </span>
                  </td>
                  <td>
                    <Operation run={run} signal={signal} />
                  </td>
                  <td>{observed(signal)}</td>
                  <td>
                    <RunBadge status={run.status} />
                  </td>
                  <td>
                    <DataViewButton
                      kind="jump"
                      aria-label={copy('定位步骤') + ' · ' + name}
                      onClick={go}
                    >
                      {copy('定位步骤')}
                      <ChevronRight size={14} aria-hidden />
                    </DataViewButton>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="mi-note">
        <Info size={15} aria-hidden />
        {copy('连续重复或失败达到 3 次，或首次成功读取、调用以外的耗时达到 30 秒时标记。')}
      </p>
    </section>
  );
}

const series = [
  ['succeeded', '成功', 'accent'],
  ['failed', '失败', 'danger'],
  ['running', '进行中', 'green'],
  ['canceled', '已取消', 'muted']
] as const;
const dimensions = {
  period: { label: '时段', icon: CalendarDays, help: '按本地时间查看任务表现' },
  agent: { label: '智能体', icon: Bot, help: '按主任务的执行智能体分组' },
  model: { label: '模型', icon: Cpu, help: '按模型查看任务表现' },
  tool: { label: '工具', icon: Wrench, help: '按工具在任务中的实际占用时间比较' },
  strategy: { label: '执行策略', icon: Workflow, help: '按执行策略查看任务表现' },
  version: { label: '上下文版本', icon: GitBranch, help: '按首次记录的上下文策略版本分组' },
  result: { label: '成果', icon: PackageCheck, help: '按任务的首个成果分组' }
} as const;
type Group = ReturnType<typeof compareRuns>[number];
function TrendChart({
  report,
  days,
  hourly,
  select
}: {
  report: MonitorPerformance;
  days: number;
  hourly: boolean;
  select: (label: string) => void;
}) {
  const points = useMemo(() => periodCounts(report, hourly), [report, hourly]);
  const peak = points.reduce((max, p) => (p.count >= max.count ? p : max), points[0]!);
  if (!peak) return null;
  const step = Math.max(1, Math.ceil(peak.count / 4));
  const summary = report.summary;
  const format = new Intl.DateTimeFormat(interfaceLocale(), { month: 'short', day: 'numeric' });
  const range =
    format.format(new Date(report.since)) + ' – ' + format.format(new Date(report.generatedAt));
  const skip = Math.max(1, Math.ceil(points.length / 8));
  const peakLabel = hourly
    ? peak.label.slice(-5)
    : format.format(new Date(peak.label + 'T12:00:00'));
  const totals = {
    succeeded: summary.succeeded,
    failed: report.runs.filter((r) => r.status === 'failed').length,
    running: summary.running,
    canceled: report.runs.filter((r) => r.status === 'canceled').length
  };
  const priced = report.usageVisible !== false && summary.costs.length > 0;
  return (
    <>
      <header className="mi-heading">
        <h3>{copy('任务趋势')}</h3>
        <span>{range}</span>
        <div className="mi-legend">
          {series.map(([key, label, color]) => (
            <span key={key} data-tone={color}>
              {copy(label)}
              <b>{totals[key]}</b>
            </span>
          ))}
        </div>
      </header>
      <div className="mi-trend">
        <div className="mi-chart" role="group" aria-label={copy('任务状态分布')}>
          <div className="mi-grid" aria-hidden>
            {[4, 3, 2, 1, 0].map((n) => (
              <span key={n}>{step * n}</span>
            ))}
          </div>
          <div
            className="mi-bars"
            style={{ minWidth: points.length * Math.max(18, Math.ceil(39 / skip)) }}
          >
            {points.map((point, i) => {
              const title =
                point.label +
                ' · ' +
                series.map(([key, label]) => copy(label) + ' ' + point[key]).join(' · ');
              return (
                <Tooltip key={point.label} title={title}>
                  <ListItemButton
                    variant="row"
                    disabled={!point.count}
                    aria-label={title}
                    onClick={() => select(point.label)}
                  >
                    <span className="mi-column">
                      {series.map(
                        ([key, , color]) =>
                          !!point[key] && (
                            <span
                              key={key}
                              data-tone={color}
                              style={{ height: (point[key] / (step * 4)) * 100 + '%' }}
                            />
                          )
                      )}
                      {point.count > 0 && (points.length <= 12 || point === peak) && (
                        <b aria-hidden>{point.count}</b>
                      )}
                      {i % skip === 0 && (
                        <small>
                          {hourly ? point.label.slice(-5) : point.label.slice(5).replace('-', '/')}
                        </small>
                      )}
                    </span>
                  </ListItemButton>
                </Tooltip>
              );
            })}
          </div>
        </div>
        <section className="mi-totals">
          <span>{days === 1 ? copy('近 1 天') : copy('近 {{days}} 天', { days })}</span>
          <div>
            <strong>{report.runs.length}</strong> {copy('项任务')}
          </div>
          <dl>
            <div>
              <dt>{copy('成功率')}</dt>
              <dd>{percentage(summary.succeeded, summary.completed)}</dd>
            </div>
            <div>
              <dt>{priced ? copy('已计价费用') : copy('典型耗时 P50')}</dt>
              <dd>
                {priced
                  ? prices(summary.costs)
                  : summary.p50Ms === null
                    ? '—'
                    : duration(summary.p50Ms)}
              </dd>
            </div>
          </dl>
          <p>
            {copy('{{time}} 任务最多，共 {{count}} 项。', { time: peakLabel, count: peak.count })}
            {summary.running > 0 && (
              <>
                <br />
                {copy('有 {{count}} 项尚未结束，暂不计入耗时分布。', { count: summary.running })}
              </>
            )}
          </p>
        </section>
      </div>
    </>
  );
}

function Members({
  group,
  dimension,
  onTrace
}: {
  group: Group;
  dimension: Dimension;
  onTrace: InsightProps['onTrace'];
}) {
  return (
    <ul className="mi-members">
      {group.runs.map((run) => (
        <li key={run.runId}>
          <ListItemButton
            variant="cell"
            onClick={() => onTrace(run, dimension === 'tool' ? 'tool' : undefined)}
          >
            <span className="mi-truncate" title={run.title}>
              {run.title || copy('未命名会话')}
              <small>
                {' '}
                · {agentName(run.agentProfile)}
                {dimension === 'agent' && run.model && ' · ' + modelLabel(run.model)}
              </small>
            </span>
            <time dateTime={run.createdAt}>{shortTime(run.createdAt)}</time>
            <RunBadge status={run.status} />
            <span>
              {copy('查看执行过程')}
              <ArrowRight size={14} aria-hidden />
            </span>
          </ListItemButton>
        </li>
      ))}
    </ul>
  );
}

export function Trends({
  report,
  onTrace,
  days,
  selected,
  onCompare
}: InsightProps & {
  selected?: Dimension;
  onCompare?(dimension: Dimension, days: MonitorDays): void;
}) {
  const [localDimension, setLocalDimension] = useState<Dimension>('model');
  const [choosing, setChoosing] = useState(false);
  const dimension = selected ?? localDimension;
  function setDimension(next: Dimension) {
    if (onCompare) onCompare(next, days ?? 7);
    else setLocalDimension(next);
  }
  const [expanded, setExpanded] = useState<string | null>(null);
  const selectedGroup = useRef<HTMLButtonElement>(null);
  const interval =
    days ?? Math.round((Date.parse(report.generatedAt) - Date.parse(report.since)) / 86400000);
  const hourly = interval === 1;
  const groups = useMemo(
    () => compareRuns(report.runs, dimension, hourly),
    [report.runs, dimension, hourly]
  );
  const tools = dimension === 'tool';
  const agents = agentOptions(report.runs);
  const usage = report.usageVisible !== false && !tools;
  const byAgent = dimension === 'agent';
  const tokens =
    usage &&
    (byAgent ? report.runs.some((r) => r.tokens != null) : groups.some((g) => g.tokens !== null));
  const priced = usage && groups.some((g) => g.costs.length > 0);
  const effort = groups.some((g) => g.toResult !== null);
  const maxP95 = groups.reduce((max, group) => Math.max(max, group.p95Ms ?? 0), 0);
  const { label, icon: Icon, help } = dimensions[dimension];
  const headings = [
    label,
    '任务数',
    '成功 / 已结束',
    'P50',
    'P95',
    ...(tools ? ['工具调用', '工具错误率'] : []),
    ...(effort ? ['首个成果请求', '收尾请求', '核验 / 改动'] : []),
    ...(tokens ? [byAgent ? '已记录 Token' : 'Token 用量'] : []),
    ...(priced ? ['已计价费用'] : [])
  ].map((l) => copy(l));
  const maxCost = new Map<string, number>();
  if (priced)
    for (const group of groups)
      for (const cost of group.costs)
        maxCost.set(
          cost.currency,
          Math.max(maxCost.get(cost.currency) ?? 0, Number(cost.costDecimal))
        );
  return (
    <section className="mi-section">
      {days && onCompare && (
        <div className="mon-bar monitor-grouping">
          <span>{copy(help)}</span>
          <Button variant="outlined" onClick={() => setChoosing(true)} aria-haspopup="dialog">
            {copy('对比维度')} · {copy(label)} <ChevronDown size={14} aria-hidden />
          </Button>
          {choosing && (
            <MonitorFilters
              days={days}
              close={() => setChoosing(false)}
              range={{
                dimension,
                choices: (Object.keys(dimensions) as Dimension[]).map((value) => ({
                  value,
                  label: copy(dimensions[value].label)
                })),
                apply: (value: Dimension, period: MonitorDays) => {
                  setExpanded(null);
                  onCompare(value, period);
                }
              }}
            />
          )}
        </div>
      )}
      <TrendChart
        report={report}
        days={interval}
        hourly={hourly}
        select={(period) => {
          setDimension('period');
          setExpanded(JSON.stringify(period));
          requestAnimationFrame(() => {
            selectedGroup.current?.focus({ preventScroll: true });
            selectedGroup.current?.scrollIntoView?.({ block: 'nearest' });
          });
        }}
      />
      <header className="mi-heading">
        <h3>{copy('分组对比')}</h3>
        <span>{copy(help)}</span>
        <div className="mi-tabs mi-dimensions" role="group" aria-label={copy('对比维度')}>
          {(Object.keys(dimensions) as Dimension[]).map((key) => (
            <DataViewButton
              kind="filter"
              key={key}
              aria-pressed={dimension === key}
              onClick={() => {
                setDimension(key);
                setExpanded(null);
              }}
            >
              {copy(dimensions[key].label)}
            </DataViewButton>
          ))}
        </div>
      </header>
      {groups.length === 0 ? (
        <p role="status" className="mi-empty">
          {copy('当前样本没有工具调用记录。')}
        </p>
      ) : (
        <table
          className="mi-table mi-comparison"
          data-priced={priced}
          aria-label={copy('分组对比')}
        >
          <thead>
            <tr>
              {headings.map((h) => (
                <th key={h} scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groups.map((g) => {
              const key = JSON.stringify(g.label ?? null);
              const recorded = byAgent && tokens ? recordedTokens(g.runs) : undefined;
              const open = expanded === key;
              const toggle = () => setExpanded(open ? null : key);
              const agent = dimension === 'agent' && g.label ? agents.get(g.label) : undefined;
              const name =
                agent?.label ??
                (g.label
                  ? dimension === 'model'
                    ? modelLabel(g.label)
                    : dimension === 'result'
                      ? resultLabel(g.runs[0]!.effort!.result)
                      : g.label
                  : copy('未记录'));
              const reference =
                dimension === 'agent'
                  ? agent?.profile && agent.profile.kind !== 'default'
                    ? agent.profile.agentId
                    : undefined
                  : dimension === 'result'
                    ? undefined
                    : g.label;
              return (
                <Fragment key={key}>
                  <tr onClick={toggle}>
                    <th scope="row">
                      <ListItemButton
                        variant="row"
                        aria-label={name}
                        aria-description={g.partial ? copy('记录不完整') : undefined}
                        aria-expanded={open}
                        ref={open ? selectedGroup : undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle();
                        }}
                      >
                        <ChevronDown size={14} aria-hidden />
                        <Icon size={16} aria-hidden />
                        <span className="mi-truncate" title={name}>
                          {name}
                        </span>
                        {g.partial && <Partial />}
                      </ListItemButton>
                    </th>
                    <td data-label={headings[1]}>{g.count}</td>
                    <td data-label={headings[2]}>
                      {g.succeeded} / {g.completed}
                    </td>
                    <td data-label={headings[3]}>{g.p50Ms === null ? '—' : duration(g.p50Ms)}</td>
                    <td data-label={headings[4]}>
                      <div className="mi-measure">
                        {!priced && maxP95 > 0 && g.p95Ms !== null && (
                          <span className="mi-track" aria-hidden>
                            <span style={{ width: (100 * g.p95Ms) / maxP95 + '%' }} />
                          </span>
                        )}
                        <span>{g.p95Ms === null ? '—' : duration(g.p95Ms)}</span>
                      </div>
                    </td>
                    {tools && (
                      <>
                        <td data-label={headings[5]}>{g.toolCalls}</td>
                        <td data-label={headings[6]}>
                          {percentage(g.toolFailures, g.toolCalls)} ({g.toolFailures}/{g.toolCalls})
                        </td>
                      </>
                    )}
                    {effort &&
                      [
                        g.toResult,
                        g.closing,
                        g.changed ? g.verified + ' / ' + g.changed : null
                      ].map((value, index) => (
                        <td key={index} data-label={headings[5 + index]}>
                          {value ?? '—'}
                        </td>
                      ))}
                    {tokens && (
                      <td data-label={headings[effort ? 8 : 5]}>
                        {(recorded?.total ?? g.tokens)?.toLocaleString(interfaceLocale()) ?? (
                          <span className="mi-missing" title={copy('未记录')}>
                            —
                          </span>
                        )}
                        {recorded && recorded.count > 0 && recorded.count < g.count && (
                          <small className="mi-coverage">
                            {copy('覆盖 {{known}} / {{total}} 项', {
                              known: recorded.count,
                              total: g.count
                            })}
                          </small>
                        )}
                      </td>
                    )}
                    {priced && (
                      <td data-label={headings.at(-1)}>
                        <div>
                          {g.costs.length ? (
                            g.costs.map((cost) => {
                              const max = maxCost.get(cost.currency) ?? 0;
                              return (
                                <div className="mi-cost" key={cost.currency}>
                                  {max > 0 && (
                                    <span aria-hidden className="mi-track">
                                      <span
                                        style={{
                                          width:
                                            Math.max(0, Number(cost.costDecimal) / max) * 100 + '%'
                                        }}
                                      />
                                    </span>
                                  )}
                                  {prices([cost])}
                                </div>
                              );
                            })
                          ) : (
                            <span className="mi-missing" title={copy('未记录')}>
                              —
                            </span>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                  {open && (
                    <tr className="mi-child">
                      <td colSpan={headings.length}>
                        {reference && reference !== name && (
                          <CopyableText className="mi-reference" value={reference} ellipsis />
                        )}
                        <p>
                          {copy('成功率')} {percentage(g.succeeded, g.completed)} · {copy('失败率')}{' '}
                          {percentage(g.failed, g.completed)} · {copy('工具错误率')}{' '}
                          {percentage(g.toolFailures, g.toolCalls)} ({g.toolFailures}/{g.toolCalls})
                        </p>
                        <Members group={g} dimension={dimension} onTrace={onTrace} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="mi-note">
        <Info size={15} aria-hidden />
        {copy('成功率和耗时只计算已结束的任务，包含取消。')}{' '}
        {usage &&
          (priced ? copy('无报价的模型请求不计入费用。') : copy('当前样本没有已计价费用。'))}
        {tools && copy('同一任务可能使用多种工具。工具错误率按调用次数计算。')}
        {effort && copy('首个成果和收尾的请求数取中位数，仅回复的任务计全部请求。')}
      </p>
    </section>
  );
}
