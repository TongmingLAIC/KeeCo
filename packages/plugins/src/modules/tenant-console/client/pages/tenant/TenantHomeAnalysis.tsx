import './TenantHomeAnalysis.css';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import dayjs from 'dayjs';
import { Bot, UsersRound } from 'lucide-react';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import type { UsageSummary } from '@keeco/shared/api';
import {
  rebaseAdminHref,
  useAdminRouteQuery,
  withRouteQuery
} from '@keeco/shared/menu/consoleRoutes';
import {
  HomeCostMetric,
  HomeGrid,
  HomeRankingPanel,
  HomeRequestsMetric,
  HomeTrendPanel,
  HomeUsageFeedback,
  formatHomeTokens,
  homeUsageFigures
} from '@keeco/plugins/libraries/console/client/pages/shared/analysis/ConsoleHomeAnalysis';
import {
  activeUserCallVolumeRanking,
  rankBreakdown
} from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisMetrics';
import {
  isRecentDays,
  matchTimePreset,
  type AnalysisRangeValue,
  type AnalysisSpecialPeriod
} from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisTimeRange';
import { buildTenantNavigation } from '../../navigation';

/** Compact homepage projection of the existing usage authority. */
export function TenantHomeAnalysis({
  usage,
  range,
  period,
  loading,
  failed = false,
  onRetry,
  memberCount,
  modelStatus,
  rangeToolbar
}: {
  usage?: UsageSummary;
  range: AnalysisRangeValue;
  period?: AnalysisSpecialPeriod;
  loading: boolean;
  failed?: boolean;
  onRetry?: () => void;
  memberCount?: number;
  rangeToolbar?: ReactNode;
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
  const models = [...(usage?.byModel ?? [])]
    .sort((a, b) => b.requestCount - a.requestCount)
    .slice(0, usagePage ? 3 : 5);
  const modelUsageHref = usageHref({ distribution: 'model', metric: 'requests' });
  const tokenHref = usageHref({ distribution: 'model', metric: 'tokens' });
  const tokenTotal = figures.knownTokens ? usage?.totals.totalTokens : undefined;
  const tokenSummary = (
    <span
      className="enterprise-model-tokens"
      title={
        tokenTotal != null && figures.days
          ? `日均 ${formatHomeTokens(tokenTotal / figures.days)}`
          : undefined
      }
    >
      Token 总量 <strong>{tokenTotal != null ? formatHomeTokens(tokenTotal) : '—'}</strong>
    </span>
  );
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

      <HomeTrendPanel
        enterprise={{ rangeToolbar }}
        figures={figures}
        link={(metric) => usageHref({ metric })}
        emptyDescription="成员通过智能体或 API 调用模型后，这里会显示用量趋势。"
      />
      <HomeRankingPanel
        figures={figures}
        title="模型调用排行"
        table={{
          href: modelUsageHref,
          summary: tokenHref ? <Link to={tokenHref}>{tokenSummary}</Link> : tokenSummary
        }}
        link={{ to: modelUsageHref, label: '查看全部' }}
        items={models}
        available={Boolean(usage?.byModel)}
        empty="所选日期内暂无模型调用"
        refresh={modelStatus}
      />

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
