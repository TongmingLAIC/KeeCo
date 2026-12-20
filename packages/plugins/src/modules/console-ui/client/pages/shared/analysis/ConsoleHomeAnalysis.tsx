import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import dayjs from 'dayjs';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button, Dropdown, InlineTabs, Skeleton } from '@keeco/components/basic';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard } from '@keeco/components/advanced/MetricCard';
import type { UsageBreakdown, UsageSummary, UsageTotals } from '@keeco/shared/api';
import { formatTokens, formatYuan } from '@keeco/shared/domain';
import { withRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import {
  successRate,
  usageMetricIcons,
  trendToPoints,
  type AnalysisRankItem,
  type AnalysisTrendMetric
} from './analysisMetrics';
import {
  analysisBucketGrainLabel,
  analysisPeriodLabel,
  analysisTrendInterval,
  type AnalysisRangeValue,
  type AnalysisSpecialPeriod
} from './analysisTimeRange';
import { EnterpriseUsageTable } from './EnterpriseUsageTable';
import { EnterpriseUsageTrend } from './EnterpriseUsageTrend';
import { HomeUsageTrend } from './HomeUsageTrend';
import './ConsoleHomeAnalysis.css';

export type HomeTrendMetricOption = { key: AnalysisTrendMetric; label: string };

const trendMetrics: HomeTrendMetricOption[] = [
  { key: 'requests', label: '调用次数' },
  { key: 'tokens', label: 'Token' },
  { key: 'cost', label: '成本' }
];

function validCost(value: UsageTotals['cost']) {
  return value != null && String(value).trim() !== '' && Number.isFinite(Number(value));
}

function hasPricingGaps(totals?: UsageTotals) {
  return Boolean(
    totals?.unpricedRequestCount ||
    totals?.unconvertedRequestCount ||
    (totals?.pricingStatus && totals.pricingStatus !== 'complete')
  );
}

export type HomeUsageFigures = ReturnType<typeof homeUsageFigures>;

/** How a management home reads one usage summary: what is known, pending or unavailable. */
export function homeUsageFigures({
  usage,
  range,
  period,
  loading,
  failed = false,
  denied = false,
  onRetry,
  cost = true
}: {
  usage?: UsageSummary;
  range: AnalysisRangeValue;
  period?: AnalysisSpecialPeriod;
  loading: boolean;
  failed?: boolean;
  denied?: boolean;
  onRetry?: () => void;
  /** `false` where costs in several currencies cannot be added into one amount. */
  cost?: boolean;
}) {
  const interval = analysisTrendInterval(range, period);
  const elapsed = elapsedRange(range, interval);
  // Averages divide by the days that have passed; a month or billing period still running
  // must not count its future days.
  const days = elapsed ? elapsed[1].startOf('day').diff(elapsed[0].startOf('day'), 'day') + 1 : 0;
  const totals = usage?.totals;
  const pendingOnly = Boolean(usage?.meta?.hasMissingEvents && totals?.requestCount === 0);
  const rawCost = totals?.cost;
  const missingCost = hasPricingGaps(totals);
  const knownCost = !pendingOnly && !missingCost && validCost(rawCost);
  const knownTokens = Boolean(totals && !pendingOnly && !totals.missingUsageRequestCount);
  const firstRead = !usage && loading;
  const unavailable = denied ? '无权查看用量' : failed ? '用量读取失败' : undefined;
  const reason = (fallback: string) =>
    firstRead
      ? undefined
      : !usage
        ? (unavailable ?? '用量暂不可用')
        : pendingOnly
          ? '用量正在归集'
          : fallback;
  const rankingState = (available: boolean, empty: string) =>
    firstRead ? null : !usage ? (unavailable ?? '暂不可用') : available ? empty : '暂不可用';
  const feedback = [
    usage?.meta?.isRecalculating && '用量正在重新计算。',
    usage?.meta?.hasMissingEvents && '部分用量尚未归集。',
    // Failed deliveries also leave usage incomplete, even when nothing is pending.
    (usage?.meta?.failedDeliveryEvents ?? 0) > 0 &&
      `投递失败 ${usage?.meta?.failedDeliveryEvents ?? 0} 次。`,
    cost && Boolean(totals?.unpricedRequestCount) && '部分请求缺少价格。',
    cost && Boolean(totals?.unconvertedRequestCount) && '部分请求缺少结算汇率。',
    cost &&
      missingCost &&
      !totals?.unpricedRequestCount &&
      !totals?.unconvertedRequestCount &&
      '成本计量不完整。',
    Boolean(totals?.missingUsageRequestCount) && '部分请求缺少 Token 计量。'
  ]
    .filter(Boolean)
    .join('');
  return {
    usage,
    range,
    period,
    loading,
    failed,
    denied,
    onRetry,
    interval,
    elapsed,
    days,
    totals,
    pendingOnly,
    rawCost,
    knownCost,
    knownTokens,
    firstRead,
    rate: successRate(usage?.trend ?? []),
    reason,
    rankingState,
    feedback
  };
}

/** The date range row above the metrics; the range filters every panel below it. */
export function HomeRangeRow({ children }: { children: ReactNode }) {
  return <div className="console-home-range">{children}</div>;
}

/** Two panels side by side: wide and narrow, or `even` halves. */
export function HomeGrid({ even = false, children }: { even?: boolean; children: ReactNode }) {
  return (
    <div className={even ? 'console-home-grid console-home-grid-even' : 'console-home-grid'}>
      {children}
    </div>
  );
}

export function HomeStaleNotice({
  updatedAt,
  fetching,
  onRetry
}: {
  updatedAt: number;
  fetching: boolean;
  onRetry: () => void;
}) {
  return (
    <StatusNotice as="div" tone="error" role="alert" className="console-home-feedback">
      <span>刷新失败，当前显示 {dayjs(updatedAt).format('MM-DD HH:mm')} 的结果。</span>
      <Button type="link" loading={fetching} onClick={onRetry}>
        重试
      </Button>
    </StatusNotice>
  );
}

export function HomeUsageFeedback({ figures }: { figures: HomeUsageFigures }) {
  if (!figures.feedback) return null;
  return (
    <StatusNotice as="p" tone="info" role="status" className="console-home-feedback">
      {figures.feedback}
    </StatusNotice>
  );
}

export function HomeCostMetric({ figures, to }: { figures: HomeUsageFigures; to?: string }) {
  const { knownCost, rawCost, days } = figures;
  return (
    <MetricCard
      label="成本"
      icon={usageMetricIcons.cost}
      loading={figures.firstRead}
      unavailable={!knownCost}
      value={knownCost ? formatYuan(Number(rawCost)) : undefined}
      meta={
        knownCost ? (
          <span title={`日均 ${days ? formatYuan(Number(rawCost) / days) : '—'}`}>
            {analysisPeriodLabel(figures.range, figures.period)}已计价
          </span>
        ) : (
          figures.reason('部分请求未计价')
        )
      }
      to={to}
    />
  );
}

export function HomeTokensMetric({ figures, to }: { figures: HomeUsageFigures; to?: string }) {
  const { knownTokens, totals, days } = figures;
  return (
    <MetricCard
      label="Token"
      icon={usageMetricIcons.tokens}
      loading={figures.firstRead}
      unavailable={!knownTokens}
      value={knownTokens && totals ? formatHomeTokens(totals.totalTokens) : undefined}
      meta={
        knownTokens && totals
          ? `日均 ${days ? formatHomeTokens(totals.totalTokens / days) : '—'}`
          : figures.reason('部分请求缺少计量')
      }
      to={to}
    />
  );
}

export function HomeRequestsMetric({
  figures,
  to,
  unit = '次'
}: {
  figures: HomeUsageFigures;
  to?: string;
  unit?: string | null;
}) {
  const { totals, pendingOnly, rate } = figures;
  return (
    <MetricCard
      label="调用次数"
      icon={usageMetricIcons.requests}
      tone="primary"
      loading={figures.firstRead}
      unavailable={!totals || pendingOnly}
      value={totals?.requestCount.toLocaleString()}
      unit={unit}
      meta={
        totals && !pendingOnly ? `成功率 ${rate == null ? '—' : `${rate}%`}` : figures.reason('')
      }
      to={to}
    />
  );
}

export function HomeTrendPanel({
  figures,
  metrics = trendMetrics,
  link,
  emptyDescription,
  enterprise
}: {
  figures: HomeUsageFigures;
  metrics?: HomeTrendMetricOption[];
  link: (metric: AnalysisTrendMetric) => string | undefined;
  emptyDescription: string;
  enterprise?: { rangeToolbar?: ReactNode; requestTitle?: string };
}) {
  const [metric, setMetric] = useState<AnalysisTrendMetric>(metrics[0]!.key);
  const { usage, totals, loading, failed, denied, onRetry, pendingOnly, interval, elapsed } =
    figures;
  const points = trendToPoints(usage?.trend ?? [], metric, interval, elapsed ?? figures.range);
  const retry = onRetry && <Button onClick={onRetry}>重试</Button>;

  const title = {
    requests: enterprise?.requestTitle ?? '企业调用趋势',
    tokens: 'Token 用量趋势',
    cost: '成本趋势'
  }[metric];
  const body = !usage ? (
    loading ? (
      <ContentState busy title="正在加载用量" className="console-home-state" />
    ) : denied ? (
      <ContentState
        tone="warning"
        title="无权查看用量"
        description="当前账号没有读取这些用量的权限，权限变更后可重新读取。"
        className="console-home-state"
        actions={retry}
      />
    ) : failed ? (
      <ContentState
        tone="error"
        title="用量读取失败"
        description="所选日期范围保持不变，可重新读取。"
        className="console-home-state"
        actions={retry}
      />
    ) : (
      <ContentState title="用量暂不可用" className="console-home-state" />
    )
  ) : pendingOnly ? (
    <ContentState busy title="正在归集用量" className="console-home-state" />
  ) : totals?.requestCount === 0 && usage.meta?.hasMissingEvents !== true ? (
    <ContentState
      title="所选日期内暂无调用"
      description={emptyDescription}
      className="console-home-state"
    />
  ) : metric === 'cost' && !figures.knownCost ? (
    <ContentState
      title="成本计量不完整"
      description="部分请求缺少价格或结算汇率，暂不绘制成本趋势。"
      className="console-home-state"
    />
  ) : metric === 'tokens' && !figures.knownTokens ? (
    <ContentState
      title="Token 计量不完整"
      description="部分请求缺少 Token 计量，暂不绘制 Token 趋势。"
      className="console-home-state"
    />
  ) : usage.trend ? (
    enterprise ? (
      <EnterpriseUsageTrend data={points} metric={metric} label={title} />
    ) : (
      <HomeUsageTrend data={points} metric={metric} interval={interval} />
    )
  ) : (
    <ContentState title="用量趋势暂不可用" className="console-home-state" />
  );

  if (enterprise) {
    return (
      <PagePanel
        title={
          <span className="enterprise-home-trend-title">
            <Dropdown
              trigger={['click']}
              menu={{
                items: metrics,
                selectable: true,
                selectedKeys: [metric],
                onClick: ({ key }) => setMetric(key as AnalysisTrendMetric)
              }}
            >
              <Button type="text" className="enterprise-home-trend-picker" aria-haspopup="menu">
                {title}
                <ChevronDown size={16} aria-hidden />
              </Button>
            </Dropdown>
            <HomeLink to={link(metric)}>用量分析</HomeLink>
          </span>
        }
        extra={enterprise.rangeToolbar}
        className="enterprise-home-trend"
        aria-busy={loading}
      >
        {body}
      </PagePanel>
    );
  }
  return (
    <PagePanel
      title="用量趋势"
      description={`${analysisBucketGrainLabel(figures.range, figures.period)}统计`}
      className="console-home-trend"
      aria-busy={loading}
      extra={<HomeLink to={link(metric)}>用量分析</HomeLink>}
    >
      <InlineTabs
        aria-label="趋势指标"
        activeKey={metric}
        onChange={(key) => setMetric(key as AnalysisTrendMetric)}
        items={metrics}
      />
      {body}
    </PagePanel>
  );
}

export function HomeRankingPanel({
  figures,
  title,
  link,
  items,
  available,
  empty,
  icon,
  unit,
  refresh,
  table
}: {
  figures: HomeUsageFigures;
  title: string;
  link?: { to?: string; label: string };
  /** Whether the summary carries this ranking at all; an empty ranking is still available. */
  available: boolean;
  empty: string;
  icon?: ReactNode;
  unit?: string;
  /** A ranking read on its own, so its failure keeps the totals and is retried alone. */
  refresh?: { loading: boolean; error: boolean; retry: () => void };
} & (
  | { items: AnalysisRankItem[]; table?: undefined }
  | { items: UsageBreakdown[]; table: { href?: string; summary: ReactNode } }
)) {
  return (
    <PagePanel
      title={title}
      flush={Boolean(table && items.length)}
      className={table ? 'enterprise-model-ranking' : ''}
      extra={
        link && (
          <>
            {table?.summary}
            <HomeLink to={link.to}>{link.label}</HomeLink>
          </>
        )
      }
    >
      {refresh?.error && (figures.usage || !figures.failed) && (
        <StatusNotice as="div" tone="error" role="alert" className="console-home-feedback">
          <span>{items.length ? `${title}刷新失败，显示上次结果` : `${title}加载失败`}</span>
          <Button type="link" onClick={refresh.retry} loading={refresh.loading}>
            重试排行
          </Button>
        </StatusNotice>
      )}
      {(!refresh?.error || items.length > 0) &&
        (!items.length ? (
          <RankingPlaceholder
            loading={figures.firstRead || Boolean(refresh?.loading && !available)}
            state={figures.rankingState(available, empty)}
          />
        ) : table ? (
          <ModelUsageTable rows={items} href={table.href} />
        ) : (
          <HomeRanking items={items} icon={icon} unit={unit} numericHeader="调用" />
        ))}
    </PagePanel>
  );
}

function ModelUsageTable({ rows, href }: { rows: UsageBreakdown[]; href?: string }) {
  return (
    <EnterpriseUsageTable
      object="模型"
      action="查看用量"
      countLabel="调用次数"
      rows={rows.map((row) => ({
        id: row.id,
        name: row.label || row.id,
        count: row.requestCount.toLocaleString(),
        tokens: row.missingUsageRequestCount ? '计量不完整' : formatTokens(row.totalTokens),
        cost:
          hasPricingGaps(row) || !validCost(row.cost) ? '未完整计价' : formatYuan(Number(row.cost)),
        href: href && withRouteQuery(href, { model: row.id })
      }))}
    />
  );
}

export function HomeLink({ to, children }: { to?: string; children: ReactNode }) {
  if (!to) return null;
  return (
    <Link className="console-home-link" to={to}>
      {children}
      <ChevronRight size={14} aria-hidden />
    </Link>
  );
}

function RankingPlaceholder({ loading, state }: { loading: boolean; state: string | null }) {
  if (loading)
    return (
      <div role="status" aria-label="正在加载排行">
        <Skeleton active title={false} paragraph={{ rows: 4 }} />
      </div>
    );
  if (!state) return null;
  return (
    <StatusNotice as="p" tone="neutral" className="console-home-empty" role="status">
      {state}
    </StatusNotice>
  );
}

function HomeRanking({
  items,
  icon,
  unit,
  numericHeader
}: {
  items: AnalysisRankItem[];
  icon?: ReactNode;
  unit?: string;
  /** Column label above the numeric column; purely visual, values self-describe. */
  numericHeader?: string;
}) {
  const top = Math.max(1, ...items.map((item) => item.total));
  return (
    <>
      {numericHeader && (
        <div className="console-home-ranking-header" aria-hidden="true">
          <span>{numericHeader}</span>
        </div>
      )}
      <ol className="console-home-ranking">
      {items.map((item, index) => (
        <li key={item.id}>
          <span className="console-home-ranking-mark" aria-hidden>
            {icon ?? index + 1}
          </span>
          <span className="console-home-ranking-name" title={item.title}>
            {item.title}
          </span>
          <span className="console-home-ranking-value">
            {item.display}
            {unit ? ` ${unit}` : ''}
          </span>
          <span className="console-home-ranking-bar" aria-hidden>
            <span style={{ width: `${(Math.max(0, item.total) / top) * 100}%` }} />
          </span>
        </li>
      ))}
    </ol>
    </>
  );
}

/** The part of the range that has already happened, or null when it lies entirely ahead. */
function elapsedRange(
  range: AnalysisRangeValue,
  interval: 'hour' | 'day' | 'month'
): AnalysisRangeValue | null {
  const now = dayjs();
  if (range[0].isAfter(now)) return null;
  return [range[0], range[1].isAfter(now) ? now.endOf(interval) : range[1]];
}

export function formatHomeTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)} M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)} K`;
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}
