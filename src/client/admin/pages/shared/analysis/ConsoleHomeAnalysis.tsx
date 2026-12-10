import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import dayjs from 'dayjs';
import { Activity, Bot, ChevronRight, Coins, Hash, UsersRound } from 'lucide-react';
import { Button, InlineTabs, Skeleton } from '@keeco/components/basic';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import type { UsageSummary } from '@keeco/shared/api';
import { formatYuan } from '@keeco/shared/domain';
import { buildTenantNavigation } from '../../../navigation';
import { rebaseAdminHref, useAdminRouteQuery, withRouteQuery } from '../../../routing';
import {
  activeUserCallVolumeRanking,
  rankBreakdown,
  successRate,
  trendToPoints,
  type AnalysisRankItem,
  type AnalysisTrendMetric
} from './analysisMetrics';
import {
  analysisBucketGrainLabel,
  analysisTrendInterval,
  isRecentDays,
  matchTimePreset,
  type AnalysisRangeValue,
  type AnalysisSpecialPeriod
} from './analysisTimeRange';
import { HomeUsageTrend } from './HomeUsageTrend';
import './ConsoleHomeAnalysis.css';

export type HomeTrendMetricOption = { key: AnalysisTrendMetric; label: string };

const trendMetrics: HomeTrendMetricOption[] = [
  { key: 'requests', label: '调用次数' },
  { key: 'tokens', label: 'Token' },
  { key: 'cost', label: '成本' }
];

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
  const missingCost = Boolean(
    totals?.unpricedRequestCount ||
    totals?.unconvertedRequestCount ||
    (totals?.pricingStatus && totals.pricingStatus !== 'complete')
  );
  const knownCost =
    !pendingOnly &&
    !missingCost &&
    rawCost != null &&
    String(rawCost).trim() !== '' &&
    Number.isFinite(Number(rawCost));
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
      icon={Coins}
      loading={figures.firstRead}
      unavailable={!knownCost}
      value={knownCost ? formatYuan(Number(rawCost)) : undefined}
      meta={
        knownCost
          ? `日均 ${days ? formatYuan(Number(rawCost) / days) : '—'}`
          : figures.reason('部分请求未计价')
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
      icon={Hash}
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

export function HomeRequestsMetric({ figures, to }: { figures: HomeUsageFigures; to?: string }) {
  const { totals, pendingOnly, rate } = figures;
  return (
    <MetricCard
      label="调用次数"
      icon={Activity}
      tone="primary"
      loading={figures.firstRead}
      unavailable={!totals || pendingOnly}
      value={totals?.requestCount.toLocaleString()}
      unit="次"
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
  emptyDescription
}: {
  figures: HomeUsageFigures;
  metrics?: HomeTrendMetricOption[];
  link: (metric: AnalysisTrendMetric) => string | undefined;
  emptyDescription: string;
}) {
  const [metric, setMetric] = useState<AnalysisTrendMetric>(metrics[0]!.key);
  const { usage, totals, loading, failed, denied, onRetry, pendingOnly, interval, elapsed } =
    figures;
  const points = trendToPoints(usage?.trend ?? [], metric, interval, elapsed ?? figures.range);
  const retry = onRetry && <Button onClick={onRetry}>重试</Button>;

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
    <HomeUsageTrend data={points} metric={metric} interval={interval} />
  ) : (
    <ContentState title="用量趋势暂不可用" className="console-home-state" />
  );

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
  refresh
}: {
  figures: HomeUsageFigures;
  title: string;
  link?: { to?: string; label: string };
  items: AnalysisRankItem[];
  /** Whether the summary carries this ranking at all; an empty ranking is still available. */
  available: boolean;
  empty: string;
  icon?: ReactNode;
  unit?: string;
  /** A ranking read on its own, so its failure keeps the totals and is retried alone. */
  refresh?: { loading: boolean; error: boolean; retry: () => void };
}) {
  return (
    <PagePanel title={title} extra={link && <HomeLink to={link.to}>{link.label}</HomeLink>}>
      {refresh?.error && (figures.usage || !figures.failed) && (
        <StatusNotice as="div" tone="error" role="alert" className="console-home-feedback">
          <span>{items.length ? `${title}刷新失败，显示上次结果` : `${title}加载失败`}</span>
          <Button type="link" onClick={refresh.retry} loading={refresh.loading}>
            重试排行
          </Button>
        </StatusNotice>
      )}
      {(!refresh?.error || items.length > 0) && (
        <HomeRanking
          items={items}
          icon={icon}
          unit={unit}
          loading={figures.firstRead || Boolean(refresh?.loading && !available)}
          state={figures.rankingState(available, empty)}
        />
      )}
    </PagePanel>
  );
}

/** Compact homepage projection of the existing usage authority. */
export function ConsoleHomeAnalysis({
  usage,
  range,
  period,
  loading,
  failed = false,
  onRetry,
  memberCount,
  modelStatus
}: {
  usage?: UsageSummary;
  range: AnalysisRangeValue;
  period?: AnalysisSpecialPeriod;
  loading: boolean;
  failed?: boolean;
  onRetry?: () => void;
  memberCount?: number;
  modelStatus?: { loading: boolean; error: boolean; retry: () => void };
}) {
  const { user } = useAuth();
  const location = useLocation();
  const { tid } = useAdminRouteQuery();
  const navigation = buildTenantNavigation(tid || user?.tenantId || '');
  function entry(key: string) {
    const item = navigation.find((candidate) => candidate.key === key);
    if (
      !item ||
      (item.requiredAnyPermissions &&
        !item.requiredAnyPermissions.some((permission) =>
          hasPermission(user?.roles ?? [], permission)
        ))
    )
      return undefined;
    return rebaseAdminHref(item.to, location.pathname);
  }
  const usagePage = entry('usage');
  const usageHref = (values: Record<string, string>) =>
    usagePage && withRouteQuery(usagePage, { ...usageRangeQuery(range, period), ...values });
  const usersHref = entry('users');

  const figures = homeUsageFigures({ usage, range, period, loading, failed, onRetry });
  const models = rankBreakdown(usage?.byModel, 'requests', 5);
  const callers = activeUserCallVolumeRanking(usage).slice(0, 5);
  const agents = rankBreakdown(usage?.byAgent, 'requests', 5);
  const activeUsers = figures.pendingOnly ? undefined : usage?.activeUserCount;
  // A paged member total can lag behind callers that have since left; a share over 100% is not shown.
  const share =
    activeUsers != null && memberCount && memberCount >= activeUsers
      ? Math.round((activeUsers / memberCount) * 1000) / 10
      : undefined;

  return (
    <>
      <HomeUsageFeedback figures={figures} />
      <MetricGrid label="用量概况">
        <HomeCostMetric figures={figures} to={usageHref({ metric: 'cost' })} />
        <HomeTokensMetric figures={figures} to={usageHref({ metric: 'tokens' })} />
        <HomeRequestsMetric figures={figures} to={usageHref({ metric: 'requests' })} />
        <MetricCard
          label="活跃用户"
          icon={UsersRound}
          loading={figures.firstRead}
          unavailable={activeUsers == null}
          value={activeUsers?.toLocaleString()}
          unit="人"
          meta={
            activeUsers == null
              ? figures.reason('活跃用户暂不可用')
              : share != null
                ? `占 ${memberCount!.toLocaleString()} 名成员的 ${share}%`
                : '所选日期内有调用的成员'
          }
          to={usersHref}
        />
      </MetricGrid>

      <HomeGrid>
        <HomeTrendPanel
          figures={figures}
          link={(metric) => usageHref({ metric })}
          emptyDescription="成员通过智能体或 API 调用模型后，这里会显示用量趋势。"
        />
        <HomeRankingPanel
          figures={figures}
          title="模型排行"
          link={{ to: usageHref({ distribution: 'model' }), label: '查看全部' }}
          items={models}
          available={Boolean(usage?.byModel)}
          empty="所选日期内暂无模型调用"
          refresh={modelStatus}
        />
      </HomeGrid>

      <HomeGrid even>
        <HomeRankingPanel
          figures={figures}
          title="活跃用户"
          link={{ to: usersHref, label: '全部成员' }}
          items={callers}
          icon={<UsersRound size={16} aria-hidden />}
          unit="次"
          available={Boolean(usage?.byUser)}
          empty="所选日期内暂无成员调用"
        />
        <HomeRankingPanel
          figures={figures}
          title="智能体调用"
          link={{ to: usageHref({ distribution: 'agent' }), label: '查看全部' }}
          items={agents}
          icon={<Bot size={16} aria-hidden />}
          unit="次"
          available={Boolean(usage?.byAgent)}
          empty="所选日期内暂无智能体调用"
        />
      </HomeGrid>
    </>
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

function HomeRanking({
  items,
  loading,
  state,
  icon,
  unit
}: {
  items: AnalysisRankItem[];
  loading: boolean;
  state: string | null;
  icon?: ReactNode;
  unit?: string;
}) {
  if (!items.length) {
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
  const top = Math.max(1, ...items.map((item) => item.total));
  return (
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

/** Carries the home range into 用量分析, whose dates are inclusive calendar days. */
function usageRangeQuery(
  range: AnalysisRangeValue,
  period?: AnalysisSpecialPeriod
): Record<string, string> {
  const today = dayjs().endOf('day');
  const start = range[0].format('YYYY-MM-DD');
  const end = (range[1].isAfter(today) ? today : range[1]).format('YYYY-MM-DD');
  if (period === 'billing') return { period: 'billing', start, end: range[1].format('YYYY-MM-DD') };
  if (isRecentDays(range, 7)) return { period: 'week', start, end };
  if (matchTimePreset(range) === 'month') return { period: 'month', start, end };
  return { period: 'custom', start, end: range[1].format('YYYY-MM-DD') };
}

function formatHomeTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)} M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)} K`;
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}
