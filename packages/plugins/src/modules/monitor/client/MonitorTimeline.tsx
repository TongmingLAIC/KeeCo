import { DataViewButton } from '@keeco/components/advanced/DataViewButton';
import {
  harnessDomains,
  type HarnessDomain,
  type MonitorAgentProfile,
  type MonitorRunMetrics
} from '@keeco/contracts';
import {
  Button,
  Dropdown,
  IconButton,
  ListItemButton,
  QueryState,
  SearchInput,
  StatusNotice
} from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  BookOpen,
  Bookmark,
  ChevronDown,
  ChevronRight,
  ListTree,
  LocateFixed,
  MessageSquare,
  RefreshCw
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { useMonitorTimeline } from './monitorApi';
import { agentName, duration, finished } from './monitorFormat';
import { LoadMore, RunBadge } from './MonitorControls';
import {
  domainLabels,
  matchesSearch,
  sequence,
  StepDetail,
  StepIcon,
  stepMeta,
  stepTitle,
  type Entry
} from './MonitorStep';
import './MonitorTimeline.css';

export { isMonitorReply } from './MonitorStep';

const filters = {
  all: '全部',
  reply: '回复',
  model: '模型',
  decision: '决策',
  'decision-fallback': '决策回退',
  tool: '工具',
  approval: '审批',
  failed: '异常',
  'tool-failed': '工具异常',
  'model-failed': '模型异常',
  repeat: '重复读取',
  retry: '重试',
  read: '读取',
  wait: '等待',
  child: '子任务',
  other: '其他环节',
  evidence: '参考资料',
  recovery: '恢复位置'
} as const;
type Filter = keyof typeof filters;
const primary: Filter[] = ['all', 'reply', 'model', 'tool', 'approval', 'decision', 'failed'];
const secondary: Filter[] = [
  'tool-failed',
  'model-failed',
  'decision-fallback',
  'repeat',
  'retry',
  'read',
  'wait',
  'child',
  'other'
];

function matchesFilter(entry: Entry, filter: Filter) {
  const { step } = entry;
  switch (filter) {
    case 'all':
      return true;
    case 'tool':
    case 'decision':
    case 'approval':
      return step.phase === filter;
    case 'decision-fallback':
      return step.decision?.disposition === 'fallback' || step.decision?.disposition === 'cooldown';
    case 'tool-failed':
      return entry.failed && step.phase === 'tool';
    case 'model-failed':
      return entry.failed && entry.model;
    case 'repeat':
      return !!step.repeatedRead;
    case 'read':
      return !!step.read;
    case 'evidence':
      return !!step.evidence?.length;
    case 'recovery':
      return !!step.recoveryPoint;
    case 'other':
      return !entry.model && step.phase !== 'tool';
    default:
      return !!entry[filter];
  }
}

interface Props {
  scopeKey: string;
  runId: string;
  sessionId: string;
  itemId?: string | null;
  timeline: ReturnType<typeof useMonitorTimeline>;
  run?: MonitorRunMetrics;
  initialStepId?: string | null;
  initialFilter?:
    | 'tool-failed'
    | 'model-failed'
    | 'repeat'
    | 'failed'
    | 'approval'
    | 'decision'
    | 'decision-fallback'
    | 'tool'
    | 'model'
    | 'retry'
    | 'other'
    | 'read'
    | 'wait';
  onDetail?: () => void;
  onDiagnostic?: () => void;
  onReplyChange?: (itemId: string) => void;
}

// Labels can move to avoid one another. Their connectors still point to the exact step.
function replyMarkers(replies: Entry[], total: number, width: number) {
  const spacing = 78;
  const extent = Math.max(width, replies.length * spacing);
  const points = replies.map((entry) => ({
    entry,
    x: ((entry.position - 0.5) / total) * extent,
    label: 0
  }));
  const clusters: { first: number; last: number; center: number }[] = [];
  for (const [i, point] of points.entries()) {
    let first = i,
      center = point.x;
    while (clusters.length) {
      const previous = clusters.at(-1)!;
      if (center - previous.center >= (spacing * (i - previous.first + 1)) / 2) break;
      const size = previous.last - previous.first + 1;
      center = (previous.center * size + center * (i - first + 1)) / (i - previous.first + 1);
      first = previous.first;
      clusters.pop();
    }
    clusters.push({ first, last: i, center });
  }
  for (const { first, last, center } of clusters) {
    const start = Math.max(
      first * spacing,
      Math.min(
        center - (spacing * (last - first)) / 2,
        extent - (points.length - 1 - first) * spacing
      )
    );
    for (let i = first; i <= last; i++) points[i]!.label = start + (i - first) * spacing;
  }
  return { extent, points };
}

function TraceHeader({
  run,
  agent,
  entries,
  replies,
  anchor,
  more,
  go
}: {
  run: MonitorRunMetrics | undefined;
  agent: MonitorAgentProfile | undefined;
  entries: Entry[];
  replies: Entry[];
  anchor: Entry | undefined;
  more: boolean;
  go: (entry: Entry) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(960);
  const { extent, points } = replyMarkers(replies, entries.length, width);
  useEffect(() => {
    const node = strip.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth) setWidth(Math.max(1, node.clientWidth - 96));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [entries.length > 0]);
  useEffect(() => {
    const node = active.current;
    if (node?.parentElement)
      node.parentElement.scrollLeft =
        node.offsetLeft - (node.parentElement.clientWidth - node.offsetWidth) / 2;
    const viewport = strip.current;
    const mark = points.find((p) => p.entry === anchor);
    if (viewport && mark) viewport.scrollLeft = mark.label - width / 2;
  }, [anchor?.key, width, entries.length]);
  return (
    <div className="mon-trace-head">
      <div className="mon-trace-intro">
        <h2 title={run?.title}>{run?.title || copy('执行轨迹')}</h2>
        {run && <RunBadge status={run.status} />}
        <span className="mon-trace-agent" title={agentName(agent)}>
          {agentName(agent)}
        </span>
        <span className="mon-trace-meta">
          {[
            run && duration(run.elapsedMs),
            more
              ? copy('已加载 {{count}} 步', { count: entries.length })
              : copy('{{count}} 步', { count: entries.length }),
            copy('{{count}} 条助手回复', { count: replies.length })
          ]
            .filter(Boolean)
            .join('　·　')}
        </span>
        {!!replies.length && (
          <div className="mon-trace-jump">
            <span>{copy('定位回复')}</span>
            <div role="group" aria-label={copy('定位回复')}>
              {replies.map((entry) => (
                <ListItemButton
                  key={entry.key}
                  ref={entry === anchor ? active : undefined}
                  aria-pressed={entry === anchor}
                  onClick={() => go(entry)}
                >
                  <MessageSquare size={14} aria-hidden />
                  {copy('第 {{number}} 条', { number: entry.reply! })}
                </ListItemButton>
              ))}
            </div>
          </div>
        )}
      </div>
      {!!entries.length && (
        <div ref={strip} className="mon-trace-strip">
          <div
            className="mon-trace-ruler"
            data-replies={!!points.length}
            style={{ '--ruler-min': `${points.length * 78 + 96}px` } as CSSProperties}
          >
            <div className="mon-trace-line">
              <div
                aria-hidden
                className="mon-trace-segments"
                style={{ gap: Math.min(2, extent / entries.length / 5) }}
              >
                {entries.map((e) => (
                  <span key={e.key} data-kind={e.type} data-selected={e === anchor || undefined} />
                ))}
              </div>
              {!!points.length && (
                <svg
                  className="mon-trace-leaders"
                  aria-hidden
                  viewBox={'0 0 ' + extent + ' 26'}
                  preserveAspectRatio="none"
                >
                  {points.map(({ entry, x, label }) => (
                    <path
                      key={entry.key}
                      d={'M' + label + ',0 V2 L' + x + ',13 V26'}
                      vectorEffect="non-scaling-stroke"
                      data-active={entry === anchor}
                    />
                  ))}
                </svg>
              )}
              {points.map(({ entry: e, label }) => (
                <ListItemButton
                  className="mon-trace-marker"
                  aria-pressed={e === anchor}
                  key={e.key}
                  onClick={() => go(e)}
                  style={{ left: (label / extent) * 100 + '%' }}
                  aria-label={copy('回复 {{number}}', { number: e.reply! }) + ' · #' + e.position}
                >
                  <span>{copy('回复 {{number}}', { number: e.reply! })}</span>
                  <span>#{e.position}</span>
                </ListItemButton>
              ))}
            </div>
            <div className="mon-trace-ends">
              <span>{copy('开始')}</span>
              <span>
                {more ? copy('更多') : run && !finished(run.status) ? copy('执行中') : copy('结束')}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function TimelineView({
  entries,
  target,
  run,
  sessionId,
  initialFilter,
  onDetail,
  onDiagnostic,
  onReplyChange,
  timeline
}: Props & {
  entries: Entry[];
  target: Entry | undefined;
}) {
  const [filter, setFilter] = useState<Filter>(target?.reply ? 'all' : (initialFilter ?? 'all'));
  const [domain, setDomain] = useState<HarnessDomain>();
  const counts = useMemo(() => {
    const totals = new Map<HarnessDomain, number>();
    for (const { step } of entries) {
      const key = step.harness?.domain;
      if (key) totals.set(key, (totals.get(key) ?? 0) + 1);
    }
    return totals;
  }, [entries]);
  const [search, setSearch] = useState('');
  const [selection, setSelection] = useState<{ key: string; targetKey?: string }>();
  const [replyKey, setReplyKey] = useState<string>();
  const [detail, setDetail] = useState(false);
  const [visible, setVisible] = useState('');
  const list = useRef<HTMLOListElement>(null);
  const row = useRef<HTMLButtonElement>(null);
  const info = useRef<HTMLElement>(null);
  const replies = entries.filter((e) => e.reply);
  const anchor = target?.reply ? target : replies.find((e) => e.key === replyKey);
  const term = search.trim().toLowerCase();
  const filtered = !!term || filter !== 'all' || !!domain;
  const matches = entries.filter(
    (e) =>
      (!domain || e.step.harness?.domain === domain) &&
      matchesFilter(e, filter) &&
      matchesSearch(e, term)
  );
  const selectedKey =
    selection && selection.targetKey === target?.key ? selection.key : target?.key;
  const current = matches.find((e) => e.key === selectedKey) ?? matches[0];
  const scrollToSelection = () => {
    const node = row.current;
    const viewport = list.current;
    const parent = node?.parentElement;
    const height = parent?.getBoundingClientRect().height;
    if (!viewport || !parent || !height) return;
    viewport.scrollTop =
      parent.offsetTop - Math.floor(Math.round(viewport.clientHeight / height) / 2) * height;
  };
  const { more, pages } = timeline;
  const partial = pages?.some((p) => p.partial) || run?.partial;
  function show(entry: Entry, open = false) {
    if (!open) {
      setFilter('all');
      setDomain(undefined);
      setSearch('');
    }
    setSelection({ key: entry.key, targetKey: target?.key });
    setDetail(open);
    if (entry.reply && entry.step.event) {
      setReplyKey(entry.key);
      onReplyChange?.(entry.step.event.itemId);
    }
    if (!open)
      requestAnimationFrame(() => {
        const button = row.current;
        if (!button) return;
        scrollToSelection();
        button.focus({ preventScroll: true });
        button.scrollIntoView?.({ block: 'nearest' });
      });
  }

  useEffect(() => {
    const node = row.current;
    if (!node || !target) return;
    // The plugin can mount its first page while an enclosing loading boundary is still inert.
    const observer = new MutationObserver(reveal);
    function reveal() {
      observer.disconnect();
      if (!node || node !== row.current) return;
      const blocked = node.closest('[inert]');
      if (blocked) observer.observe(blocked, { attributeFilter: ['inert'] });
      else {
        scrollToSelection();
        node.focus({ preventScroll: true });
      }
    }
    reveal();
    return () => observer.disconnect();
  }, [target?.key]);
  useLayoutEffect(() => {
    const viewport = list.current;
    const aside = info.current;
    if (!viewport || !aside) return;
    aside.scrollTop = 0;
    if (detail && !viewport.clientWidth && aside.clientWidth) {
      aside.focus({ preventScroll: true });
      aside.scrollIntoView?.({ block: 'start' });
    } else if (!detail) scrollToSelection();
  }, [current?.key, detail, filter, term, target?.key]);
  function measure() {
    const node = list.current;
    const height = node?.firstElementChild?.getBoundingClientRect().height;
    if (!node || !height || !node.clientHeight) return;
    const first = matches[Math.round(node.scrollTop / height)];
    const last = matches[Math.round((node.scrollTop + node.clientHeight) / height) - 1];
    setVisible(
      first && last && first !== last
        ? copy('当前显示 {{start}} – {{end}}', { start: first.position, end: last.position })
        : ''
    );
  }
  useEffect(() => {
    const node = list.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (node.clientHeight && row.current?.parentElement) {
        const selected = row.current.parentElement;
        if (
          selected.offsetTop < node.scrollTop ||
          selected.offsetTop + selected.offsetHeight > node.scrollTop + node.clientHeight
        )
          scrollToSelection();
      }
      measure();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [filter, domain, term, entries]);
  function selectDomain(value?: HarnessDomain) {
    setDomain(value);
    setDetail(false);
  }
  function choose(key: Filter) {
    setFilter(key);
    setDetail(false);
  }
  return (
    <div className="mon-trace" data-detail={!!current && detail}>
      <TraceHeader
        run={run}
        agent={run?.agentProfile ?? pages?.[0]?.conversationAgent}
        entries={entries}
        replies={replies}
        anchor={anchor}
        more={more.available}
        go={show}
      />
      {partial && <StatusNotice tone="warning">{copy('记录不完整')}</StatusNotice>}
      <div className="mon-trace-columns">
        <div className="mon-trace-list">
          <div className="mon-trace-tools">
            <div className="mon-trace-filters" role="group" aria-label={copy('筛选步骤')}>
              {primary.map((key) => (
                <DataViewButton
                  kind="filter"
                  key={key}
                  aria-pressed={filter === key}
                  onClick={() => choose(key)}
                >
                  {copy(filters[key])}
                </DataViewButton>
              ))}
              <Dropdown
                trigger={['click']}
                menu={{
                  items: secondary.map((key) => ({
                    key,
                    label: copy(filters[key]),
                    onClick: () => choose(key)
                  })),
                  selectedKeys: [filter]
                }}
              >
                <DataViewButton
                  kind="filter"
                  aria-pressed={secondary.includes(filter)}
                  icon={<ChevronDown size={14} />}
                >
                  {copy(secondary.includes(filter) ? filters[filter] : '更多')}
                </DataViewButton>
              </Dropdown>
              {(!!counts.size || domain) && (
                <Dropdown
                  trigger={['click']}
                  menu={{
                    items: [
                      { key: 'all', label: copy('全部模块'), onClick: () => selectDomain() },
                      ...harnessDomains
                        .filter((key) => counts.has(key))
                        .map((key) => ({
                          key,
                          label: copy('{{name}} · {{count}} 步', {
                            name: copy(domainLabels[key]),
                            count: counts.get(key)!
                          }),
                          onClick: () => selectDomain(key)
                        }))
                    ],
                    selectedKeys: [domain ?? 'all']
                  }}
                >
                  <DataViewButton
                    kind="filter"
                    aria-pressed={!!domain}
                    icon={<ChevronDown size={14} />}
                  >
                    {copy(domain ? domainLabels[domain] : '全部模块')}
                  </DataViewButton>
                </Dropdown>
              )}
            </div>
            <div className="mon-trace-search">
              <SearchInput
                value={search}
                onChange={setSearch}
                placeholder={copy('搜索已加载步骤')}
              />
              <IconButton
                label={copy('刷新时间线')}
                icon={<RefreshCw size={16} />}
                disabled={more.busy}
                loading={timeline.refreshing}
                onClick={() => void timeline.refresh()}
              />
            </div>
          </div>
          {!matches.length && (
            <div className="mon-trace-empty" role="status">
              {entries.length ? copy('已加载的步骤中没有匹配项。') : copy('暂时没有时间线记录。')}
              {filtered && (
                <Button
                  type="text"
                  onClick={() => {
                    setSearch('');
                    setDomain(undefined);
                    choose('all');
                  }}
                >
                  {copy('清除筛选')}
                </Button>
              )}
            </div>
          )}
          <ol
            className="mon-trace-rows"
            ref={list}
            onScroll={measure}
            style={{ flexBasis: `calc(${matches.length} * var(--row-size))` }}
          >
            {matches.map((entry) => {
              const { step, key, position } = entry;
              const selected = current === entry;
              const time = entry.time;
              const title = stepTitle(entry),
                meta = stepMeta(entry);
              return (
                <li key={key} data-kind={entry.type} aria-current={selected ? 'step' : undefined}>
                  <ListItemButton
                    ref={selected ? row : undefined}
                    tabIndex={selected ? 0 : -1}
                    onKeyDown={(event) => {
                      const item = event.currentTarget.parentElement;
                      if (!item || event.altKey || event.ctrlKey || event.metaKey) return;
                      const destinations = new Map([
                        ['ArrowUp', item.previousElementSibling],
                        ['ArrowDown', item.nextElementSibling],
                        ['Home', list.current?.firstElementChild],
                        ['End', list.current?.lastElementChild]
                      ]);
                      if (!destinations.has(event.key)) return;
                      event.preventDefault();
                      destinations.get(event.key)?.querySelector('button')?.focus();
                    }}
                    onClick={() => show(entry, true)}
                    aria-pressed={selected}
                  >
                    <span className="mon-step-n">{position}</span>
                    <span className="mon-step-icon">
                      <StepIcon entry={entry} />
                    </span>
                    <time dateTime={step.startedAt} title={time}>
                      {time.slice(-8)}
                    </time>
                    <strong title={title}>{title}</strong>
                    <span className="mon-step-meta" title={meta}>
                      {meta}
                    </span>
                    <span className="mon-step-time">
                      {step.elapsedMs == null ? '—' : duration(step.elapsedMs)}
                    </span>
                    <span className="mon-step-position">
                      {selected ? (
                        <>
                          <LocateFixed size={14} aria-hidden />
                          <span>{copy('已定位')}</span>
                        </>
                      ) : (
                        <ChevronRight size={14} aria-hidden />
                      )}
                    </span>
                  </ListItemButton>
                </li>
              );
            })}
          </ol>
          <div className="mon-trace-bottom">
            <span role="status">
              {filtered
                ? copy('匹配 {{count}} / 已加载 {{total}} 步', {
                    count: matches.length,
                    total: entries.length
                  })
                : [copy('已加载 {{count}} 步', { count: entries.length }), visible]
                    .filter(Boolean)
                    .join('　·　')}
            </span>
            <DataViewButton
              kind="filter"
              icon={<BookOpen size={15} />}
              aria-pressed={filter === 'evidence'}
              onClick={() => choose('evidence')}
            >
              {copy('参考资料')}
            </DataViewButton>
            <DataViewButton
              kind="filter"
              icon={<Bookmark size={15} />}
              aria-pressed={filter === 'recovery'}
              onClick={() => choose('recovery')}
            >
              {copy('恢复位置')}
            </DataViewButton>
          </div>
          <LoadMore more={more} label={copy('加载后续步骤')} />
          {current && (
            <Button
              className="mon-trace-mobile"
              type="primary"
              icon={<ListTree size={16} />}
              onClick={() => show(current, true)}
            >
              {current.reply ? copy('查看回复详情') : copy('查看步骤详情')}
            </Button>
          )}
        </div>
        {current && (
          <aside
            ref={info}
            className="mon-trace-info"
            tabIndex={-1}
            data-kind={current.type}
            aria-label={copy('步骤详情')}
          >
            <StepDetail
              entry={current}
              entries={entries}
              anchor={anchor}
              sessionId={sessionId}
              usageVisible={!pages?.some((p) => p.usageVisible === false)}
              go={show}
              onDetail={onDetail}
              onDiagnostic={onDiagnostic}
              onBack={() => {
                setDetail(false);
                requestAnimationFrame(() => {
                  row.current?.focus({ preventScroll: true });
                  row.current?.scrollIntoView?.({ block: 'nearest' });
                });
              }}
            />
          </aside>
        )}
      </div>
    </div>
  );
}

export function TimelineBody(props: Props) {
  const { scopeKey, runId, sessionId, itemId, timeline } = props;
  const agent =
    timeline.pages?.[0]?.run?.agentProfile ??
    timeline.pages?.[0]?.conversationAgent ??
    props.run?.agentProfile;
  const entries = useMemo(
    () => sequence(timeline.pages, runId, agent),
    [timeline.pages, runId, agent]
  );
  const mismatch = timeline.pages?.some(
    (page) =>
      page.runId !== runId ||
      page.sessionId !== sessionId ||
      (page.run && (page.run.runId !== runId || page.run.sessionId !== sessionId))
  );
  const target = itemId
    ? entries.find((entry) => entry.reply && entry.step.event?.itemId === itemId)
    : props.initialStepId
      ? entries.find((entry) => entry.step.runId === runId && entry.step.id === props.initialStepId)
      : undefined;
  const { more, refreshing, error } = timeline;
  const hasTarget = !!(itemId || props.initialStepId);
  const seeking = hasTarget && !target && !mismatch && !error && more.available;
  useEffect(() => {
    if (seeking && !refreshing && !more.busy && !more.failed) void more.load();
  }, [seeking, refreshing, more]);

  return (
    <QueryState
      layout="fill"
      data={timeline.pages}
      isLoading={timeline.pending}
      error={error}
      retainDataOnError={false}
      onRetry={() => void timeline.latest()}
      loadingLabel={copy('正在读取时间线')}
      isEmpty={() => false}
    >
      {(pages) =>
        mismatch || (hasTarget && !target && !seeking) ? (
          <StatusNotice
            tone="error"
            actions={
              <Button type="text" onClick={() => void timeline.latest()}>
                {copy('重试')}
              </Button>
            }
          >
            {copy('无法匹配这条回复和任务。')}
          </StatusNotice>
        ) : seeking ? (
          more.failed ? (
            <LoadMore more={more} label={copy('加载后续步骤')} />
          ) : (
            <StatusNotice tone="loading" role="status">
              {copy('正在定位回复…')}
            </StatusNotice>
          )
        ) : (
          <TimelineView
            {...props}
            key={JSON.stringify([scopeKey, runId, sessionId])}
            run={pages[0]?.run ?? props.run}
            entries={entries}
            target={target}
          />
        )
      }
    </QueryState>
  );
}
