import { DataViewButton } from '@keeco/components/advanced/DataViewButton';
import type { MonitorPerformance, MonitorRunMetrics } from '@keeco/contracts';
import {
  Button,
  Dropdown,
  IconButton,
  ListItemButton,
  SearchInput,
  Tooltip
} from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  ArrowDownWideNarrow,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Globe2,
  MessageSquare,
  SquareTerminal,
  Wrench,
  SlidersHorizontal
} from 'lucide-react';
import { useState } from 'react';
import { RunBadge } from './MonitorControls';
import { recordedTokens } from './monitorMetrics';
import {
  agentName,
  duration,
  finished,
  modelLabel,
  percentage,
  prices,
  shortTime
} from './monitorFormat';

function DurationDistribution({ runs }: { runs: MonitorRunMetrics[] }) {
  const times = runs.filter(({ status }) => finished(status));
  const ranges = [
    [0, 5_000, copy('< 5 秒')],
    [5_000, 10_000, copy('5–10 秒')],
    [10_000, 20_000, copy('10–20 秒')],
    [20_000, 30_000, copy('20–30 秒')],
    [30_000, 60_000, copy('30–60 秒')],
    [60_000, Infinity, copy('≥ 60 秒')]
  ] as const;
  const counts = ranges.map(
    ([min, max]) => times.filter((r) => r.elapsedMs >= min && r.elapsedMs < max).length
  );
  const peak = Math.max(...counts);
  return (
    <div className="mon-dist">
      <span>{copy('耗时分布')}</span>
      {peak ? (
        <>
          <ul>
            {ranges.map(([min, , label], i) => {
              const info = label + ' · ' + counts[i];
              return (
                <li key={min}>
                  <Tooltip title={info}>
                    <span aria-label={info} role="img" tabIndex={0}>
                      <i
                        data-count={counts[i]}
                        style={{ height: (counts[i] / peak) * 100 + '%' }}
                        data-peak={counts[i] === peak}
                      />
                    </span>
                  </Tooltip>
                  <small aria-hidden>{label}</small>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <p>{copy('任务结束后会显示耗时分布。')}</p>
      )}
    </div>
  );
}

function OverviewStats({ report }: { report: MonitorPerformance }) {
  const { runs, summary: s, usageVisible } = report;
  const { count, total: tokenSum } = recordedTokens(runs);
  const priced = !!s.costs.length;
  const failed = runs.filter((r) => r.status === 'failed').length;
  const canceled = runs.filter((r) => r.status === 'canceled').length;
  return (
    <div className="mon-stats" data-usage={usageVisible !== false}>
      <div>
        <span>{copy('已加载任务')}</span>
        <strong>{runs.length}</strong>
        <small>
          {copy('{{done}} 项已结束 · {{live}} 项运行中', { done: s.completed, live: s.running })}
        </small>
      </div>
      <div>
        <span>{copy('成功率')}</span>
        <strong>{percentage(s.succeeded, s.completed)}</strong>
        <small>
          {copy('{{success}} 项成功 · {{failed}} 项失败 · {{canceled}} 项取消', {
            success: s.succeeded,
            failed,
            canceled
          })}
        </small>
      </div>
      <div className="mon-median">
        <span>{copy('典型耗时 P50')}</span>
        <strong>{duration(s.p50Ms)}</strong>
        <small>P95 · {duration(s.p95Ms)}</small>
      </div>
      {usageVisible !== false && (
        <>
          <div className="mon-tokens">
            <span>{copy('Token 用量')}</span>
            <strong data-large={(tokenSum ?? 0) > 999999999}>
              {tokenSum?.toLocaleString(interfaceLocale()) ?? '—'}
            </strong>
            <small>
              {copy('覆盖 {{known}} / {{total}} 项', { known: count, total: runs.length })}
            </small>
          </div>
          <div className="mon-price">
            {priced ? (
              <>
                <span>{copy('已计价费用')}</span>
                <strong data-large={prices(s.costs).length > 12}>{prices(s.costs)}</strong>
              </>
            ) : (
              <>
                <span>{copy('已计价费用')}</span>
                <strong>—</strong>
                <small>{copy('未计价')}</small>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function Legend({ other = false }: { other?: boolean }) {
  return (
    <div className="mon-inline mon-legend">
      {(['model', 'tool', 'wait', 'other'] as const).map((phase) =>
        phase === 'other' && !other ? null : (
          <span key={phase} data-phase={phase}>
            {copy({ model: '模型', tool: '工具', wait: '等待', other: '其他' }[phase])}
          </span>
        )
      )}
    </div>
  );
}

export function Intervals({
  run,
  phase
}: {
  run: MonitorRunMetrics;
  phase?: 'model' | 'tool' | 'wait';
}) {
  const total = run.elapsedMs;
  const segments = run.segments?.filter((s) => s.elapsedMs > 0 && (!phase || phase === s.phase));
  if (!total || (!phase && !segments?.length))
    return <span className="mon-no-time">{copy('暂无阶段计时')}</span>;
  return (
    <span className="mon-strip" aria-hidden>
      {segments?.map((s, i) => (
        <i
          key={i}
          data-phase={s.phase}
          style={{
            left: (100 * s.startMs) / total + '%',
            width: (100 * s.elapsedMs) / total + '%'
          }}
        />
      ))}
    </span>
  );
}

function TaskIcon({ run }: { run: MonitorRunMetrics }) {
  const names = run.tools.map((t) => t.name);
  const Icon = names.some((n) => n.startsWith('browser.'))
    ? Globe2
    : names.some((n) => n.startsWith('shell.'))
      ? SquareTerminal
      : run.toolCalls
        ? Wrench
        : MessageSquare;
  return <Icon size={18} aria-hidden />;
}

const pageSize = 6;
const statuses = {
  all: '全部状态',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  canceled: '已取消'
} as const;
type DecisionFilter = 'decision' | 'decision-fallback';

function decisionCounts(runs: MonitorRunMetrics[]) {
  let total = 0,
    adopted = 0,
    fallback = 0,
    cooldown = 0;
  for (const run of runs) {
    for (const { disposition, count } of run.decisions ?? []) {
      total += count;
      if (disposition === 'adopted') adopted += count;
      if (disposition === 'fallback' || disposition === 'cooldown') fallback += count;
      if (disposition === 'cooldown') cooldown += count;
    }
  }
  return { total, adopted, fallback, cooldown };
}

export function MonitorOverview({
  report,
  onOpen,
  callFilter,
  clearCallFilter
}: {
  report: MonitorPerformance;
  callFilter?: 'model' | 'tool' | undefined;
  clearCallFilter?: () => void;
  onOpen: (run: MonitorRunMetrics, filter?: DecisionFilter | 'model' | 'tool') => void;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<keyof typeof statuses>('all');
  const [decisionFilter, setDecisionFilter] = useState<DecisionFilter>();
  const decisions = decisionCounts(report.runs);
  const active = decisions.total ? decisionFilter : undefined;
  function toggleDecisionFilter(next: DecisionFilter) {
    setDecisionFilter(active === next ? undefined : next);
    setPage(0);
  }
  const [slow, setSlow] = useState(false);
  const [page, setPage] = useState(0);
  const term = search.trim().toLowerCase();
  const items = report.runs.filter(
    (r) =>
      (!callFilter || (callFilter === 'model' ? r.modelCalls : r.toolCalls) > 0) &&
      (!active || (active === 'decision' ? r.decisions?.length : decisionCounts([r]).fallback)) &&
      (!term ||
        r.title.toLowerCase().includes(term) ||
        r.model?.toLowerCase().includes(term) ||
        agentName(r.agentProfile).toLowerCase().includes(term) ||
        (r.agentProfile &&
          r.agentProfile.kind !== 'default' &&
          r.agentProfile.agentId.toLowerCase().includes(term))) &&
      (filter === 'all' || (filter === 'running' ? !finished(r.status) : r.status === filter))
  );
  if (slow) items.sort((a, b) => b.elapsedMs - a.elapsedMs);
  const pages = Math.ceil(items.length / pageSize);
  const index = Math.min(page, Math.max(0, pages - 1));
  const usage =
    report.usageVisible !== false &&
    (!!report.summary.costs.length || report.runs.some((r) => r.tokens != null));
  const priced = !!report.summary.costs.length;
  return (
    <>
      <OverviewStats report={report} />
      <div className="mon-decision-chart">
        <DurationDistribution runs={report.runs} />
        {!!decisions.total && (
          <section className="mon-bar mon-decisions" aria-label={copy('System One 决策')}>
            <div className="mon-inline">
              <h3>{copy('System One 决策')}</h3>
              <small>
                {copy(
                  '主任务共 {{total}} 次 · 采纳 {{adopted}} 次 · 回退 {{fallback}} 次',
                  decisions
                )}
                {!!decisions.cooldown &&
                  ' · ' + copy('其中 Monitor 暂停调用 {{count}} 次', { count: decisions.cooldown })}
              </small>
            </div>
            <div className="mon-inline">
              <DataViewButton
                kind="filter"
                size="small"
                aria-pressed={active === 'decision'}
                onClick={() => toggleDecisionFilter('decision')}
              >
                {copy('查看决策任务')}
              </DataViewButton>
              <DataViewButton
                kind="filter"
                size="small"
                aria-pressed={active === 'decision-fallback'}
                onClick={() => toggleDecisionFilter('decision-fallback')}
                disabled={!decisions.fallback && active !== 'decision-fallback'}
              >
                {copy('只看回退')}
              </DataViewButton>
            </div>
          </section>
        )}
      </div>
      <div className="mon-bar mon-records">
        <div className="mon-inline">
          <h2>{copy('任务记录')}</h2>
          {callFilter && (
            <DataViewButton kind="filter" size="small" aria-pressed onClick={clearCallFilter}>
              {copy(callFilter === 'model' ? '模型调用' : '工具调用')} ×
            </DataViewButton>
          )}
          <DataViewButton
            kind="summary"
            size="small"
            icon={slow ? <ArrowDownWideNarrow size={14} /> : <CalendarClock size={14} />}
            aria-pressed={slow}
            title={slow ? copy('最新在前') : copy('耗时最长优先')}
            onClick={() => {
              setSlow(!slow);
              setPage(0);
            }}
          >
            {slow ? copy('耗时最长优先') : copy('最新在前')}
          </DataViewButton>
        </div>
        <div className="mon-inline mon-search">
          <SearchInput
            className="mon-records-search"
            value={search}
            placeholder={copy('搜索任务、智能体或模型')}
            onChange={(text) => {
              setSearch(text);
              setPage(0);
            }}
          />
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              selectable: true,
              selectedKeys: [filter],
              items: [
                {
                  type: 'group',
                  label: copy('任务状态'),
                  children: Object.entries(statuses).map(([key, value]) => ({
                    key,
                    label: copy(value)
                  }))
                }
              ],
              onClick: ({ key }) => {
                setFilter(key as keyof typeof statuses);
                setPage(0);
              }
            }}
          >
            <Button aria-label={copy('筛选')} icon={<SlidersHorizontal size={15} />}>
              {filter === 'all' ? copy('筛选') : copy(statuses[filter])}
            </Button>
          </Dropdown>
        </div>
      </div>
      <div className="mon-table" data-usage={usage}>
        <div className="mon-columns mon-labels" aria-hidden>
          <span>{copy('任务 / 模型')}</span>
          <span>{copy('智能体')}</span>
          <span>{copy('状态')}</span>
          <span>{copy('开始时间')}</span>
          <span>{copy('总耗时')}</span>
          <span>{copy('执行分布')}</span>
          <span>{copy('模型调用')}</span>
          <span>{copy('工具调用')}</span>
          {usage && <span>{priced ? copy('计价费用') : copy('Token 用量')}</span>}
        </div>
        {items.slice(index * pageSize, (index + 1) * pageSize).map((run) => (
          <ListItemButton
            variant="row"
            key={run.runId}
            className="mon-columns mon-row"
            onClick={() => onOpen(run, active ?? callFilter)}
          >
            <span className="mon-inline mon-name">
              <TaskIcon run={run} />
              <span>
                <strong title={run.title}>{run.title}</strong>
                <small title={run.model}>
                  <span className="mon-mobile-agent">{agentName(run.agentProfile)} · </span>
                  {run.model ? modelLabel(run.model) : '—'}
                  {!!run.decisions?.length && (
                    <> · {copy('决策 {{count}} 次', { count: decisionCounts([run]).total })}</>
                  )}
                  {run.partial && <> · {copy('记录不完整')}</>}
                </small>
              </span>
            </span>
            <span className="mon-executor" title={agentName(run.agentProfile)}>
              {agentName(run.agentProfile)}
            </span>
            <RunBadge status={run.status} />
            <time dateTime={run.createdAt}>{shortTime(run.createdAt)}</time>
            <span className="mon-elapsed">{duration(run.elapsedMs)}</span>
            <span
              className="mon-intervals"
              title={
                copy('模型耗时') +
                ' ' +
                duration(run.modelWallMs) +
                ' · ' +
                copy('工具耗时') +
                ' ' +
                duration(run.toolWallMs)
              }
            >
              <Intervals run={run} />
            </span>
            <span className="mon-num" aria-label={copy('模型调用')}>
              {run.modelCalls}
            </span>
            <span className="mon-num" aria-label={copy('工具调用')}>
              {run.toolCalls}
            </span>
            {usage && (
              <span className="mon-fee" data-tokens={(!priced && run.tokens != null) || undefined}>
                {priced
                  ? run.costs.length
                    ? prices(run.costs)
                    : '—'
                  : (run.tokens?.toLocaleString(interfaceLocale()) ?? '—')}
              </span>
            )}
            <ChevronRight aria-hidden size={16} />
          </ListItemButton>
        ))}
      </div>
      {!items.length && (
        <div className="mon-empty" role="status">
          {copy('没有匹配的任务')}
          <Button
            type="link"
            onClick={() => {
              if (callFilter) clearCallFilter?.();
              setFilter('all');
              setSearch('');
              setPage(0);
            }}
          >
            {copy('清除筛选')}
          </Button>
        </div>
      )}
      <footer className="mon-bar mon-foot">
        <Legend other />
        <div className="mon-inline">
          <span role="status">
            {filter === 'all' && !term && !callFilter
              ? copy('已加载 {{count}} 项任务。', { count: items.length })
              : copy('匹配 {{count}} 项任务', { count: items.length })}
          </span>
          {pages > 1 && (
            <>
              <IconButton
                disabled={!index}
                label={copy('上一页')}
                icon={<ChevronLeft size={16} />}
                onClick={() => setPage(index - 1)}
              />
              {index + 1} / {pages}
              <IconButton
                disabled={index + 1 >= pages}
                type="default"
                label={copy('下一页')}
                icon={<ChevronRight size={16} />}
                onClick={() => setPage(index + 1)}
              />
            </>
          )}
        </div>
      </footer>
    </>
  );
}
