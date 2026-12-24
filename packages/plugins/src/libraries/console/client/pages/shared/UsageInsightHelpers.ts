import { useCallback } from 'react';
import {
  type UsageBillingPeriod,
  type UsageBreakdown,
  type UsageQueryParams,
  type UsageSummary,
  type UsageTotals,
  type UsageTrendPoint
} from '@keeco/shared/api';
import { EMPTY_CACHE_TOKEN_BUCKETS, resolveCacheTokenBuckets } from '@keeco/shared/domain';
import {
  buildUsageCallVolumeQueryParams,
  normalizeUsageCallVolumeTrend,
  type UsageCallVolumePeriod,
  type UsageInsightExportPayload,
  type UsageInsightSummary
} from '@keeco/components/advanced';

export { useUsageInsightControls } from '@keeco/components';

/** 成员用量洞察：同一时间范围内的汇总、趋势和模型分布。 */
export const MEMBER_USAGE_INSIGHT_SECTIONS = 'totals,trend_basic,by_model';

/** 租户分析洞察：同一时间范围内的平台汇总、租户和模型分布。 */
export const PLATFORM_TENANT_ANALYSIS_SECTIONS = 'totals,trend_basic,by_tenant,by_model';

/** 租户用量洞察：汇总 + 趋势 + 智能体 / 模型 / API Key 分布。 */
export const TENANT_USAGE_INSIGHT_SECTIONS =
  'totals,trend_basic,by_agent,by_instance,by_model,by_api_key';

/** 平台用量洞察：汇总 + 趋势 + 租户 / 供应商 / API Key 分布。 */
export const PLATFORM_USAGE_INSIGHT_SECTIONS =
  'totals,trend_basic,by_tenant,by_provider,by_api_key';

const EMPTY_USAGE_INSIGHT_SUMMARY: UsageInsightSummary = {
  requestCount: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  ...EMPTY_CACHE_TOKEN_BUCKETS,
  costCents: 0
};

export function normalizeUsageInsightTrend(
  trend: UsageTrendPoint[] | undefined,
  period: UsageCallVolumePeriod,
  anchorDate: Date,
  billingPeriod?: UsageBillingPeriod
): UsageTrendPoint[] {
  return normalizeUsageCallVolumeTrend(trend, period, anchorDate, billingPeriod);
}

export function usageTotalsToInsightSummary(
  totals?: UsageTotals,
  trend?: UsageTrendPoint[]
): UsageInsightSummary {
  const summary = totals ?? EMPTY_USAGE_INSIGHT_SUMMARY;
  return {
    requestCount: summary.requestCount,
    promptTokens: summary.promptTokens,
    completionTokens: summary.completionTokens,
    totalTokens: summary.totalTokens,
    ...resolveCacheTokenBuckets(summary),
    costCents: summary.costCents,
    costByCurrency: summary.costByCurrency,
    successCount: trend ? sumTrend(trend, 'successCount') : undefined,
    failureCount: trend ? sumTrend(trend, 'failureCount') : undefined
  };
}

export function usageBreakdownToInsightSummary(item?: UsageBreakdown): UsageInsightSummary {
  return usageTotalsToInsightSummary(item);
}

export function sortUsageBreakdowns(items: UsageBreakdown[] | undefined): UsageBreakdown[] {
  return [...(items ?? [])].sort(
    (a, b) => b.requestCount - a.requestCount || b.totalTokens - a.totalTokens
  );
}

export function filterUsageBreakdownsByIds(
  items: UsageBreakdown[] | undefined,
  ids: Iterable<string>
): UsageBreakdown[] {
  const allowed = ids instanceof Set ? ids : new Set(ids);
  return sortUsageBreakdowns((items ?? []).filter((item) => allowed.has(item.id)));
}

export function agentBreakdownFromSummary(data?: UsageSummary): UsageBreakdown[] {
  if (data?.byAgent && data.byAgent.length > 0) {
    return sortUsageBreakdowns(data.byAgent);
  }
  return sortUsageBreakdowns(data?.byInstance);
}

export function buildInsightSummaryFromTrend(
  trend: UsageTrendPoint[],
  costByCurrency?: UsageTotals['costByCurrency']
): UsageInsightSummary {
  const cache = trend.reduce(
    (acc, point) => {
      const buckets = resolveCacheTokenBuckets(point);
      return {
        cachedTokens: acc.cachedTokens + buckets.cachedTokens,
        implicitCacheHitTokens: acc.implicitCacheHitTokens + buckets.implicitCacheHitTokens,
        explicitCacheReadTokens: acc.explicitCacheReadTokens + buckets.explicitCacheReadTokens,
        explicitCacheCreateTokens: acc.explicitCacheCreateTokens + buckets.explicitCacheCreateTokens
      };
    },
    { ...EMPTY_CACHE_TOKEN_BUCKETS }
  );
  return {
    requestCount: trend.reduce((sum, point) => sum + point.requestCount, 0),
    promptTokens: trend.reduce((sum, point) => sum + point.promptTokens, 0),
    completionTokens: trend.reduce((sum, point) => sum + point.completionTokens, 0),
    totalTokens: trend.reduce((sum, point) => sum + point.totalTokens, 0),
    ...cache,
    costCents: trend.reduce((sum, point) => sum + point.costCents, 0),
    costByCurrency: costByCurrency,
    successCount: trend.reduce((sum, point) => sum + point.successCount, 0),
    failureCount: trend.reduce((sum, point) => sum + point.failureCount, 0)
  };
}

export function useTenantUsageInsightExport(
  fetchStatistics: (params: UsageQueryParams) => Promise<UsageSummary>,
  sections: string
) {
  return useCallback(
    async (period: UsageCallVolumePeriod, date: Date): Promise<UsageInsightExportPayload> => {
      const params = buildUsageCallVolumeQueryParams(period, date, undefined, sections);
      const data = await fetchStatistics(params);
      const trend = normalizeUsageInsightTrend(data.trend, period, date, data.billingPeriod);
      return {
        summary: buildInsightSummaryFromTrend(trend, data.totals?.costByCurrency),
        trend,
        billingPeriod: data.billingPeriod,
        breakdown: agentBreakdownFromSummary(data),
        modelBreakdown: sortUsageBreakdowns(data.byModel),
        apiKeyBreakdown: sortUsageBreakdowns(data.byApiKey)
      };
    },
    [fetchStatistics, sections]
  );
}

export function usePlatformUsageInsightExport(
  fetchStatistics: (params: UsageQueryParams) => Promise<UsageSummary>,
  sections: string
) {
  return useCallback(
    async (period: UsageCallVolumePeriod, date: Date): Promise<UsageInsightExportPayload> => {
      const params = buildUsageCallVolumeQueryParams(period, date, undefined, sections);
      const data = await fetchStatistics(params);
      const trend = normalizeUsageInsightTrend(data.trend, period, date);
      return {
        summary: buildInsightSummaryFromTrend(trend, data.totals?.costByCurrency),
        trend,
        breakdown: sortUsageBreakdowns(data.byTenant),
        modelBreakdown: sortUsageBreakdowns(data.byProvider),
        apiKeyBreakdown: sortUsageBreakdowns(data.byApiKey)
      };
    },
    [fetchStatistics, sections]
  );
}

function sumTrend(items: UsageTrendPoint[], key: 'successCount' | 'failureCount'): number {
  return items.reduce((sum, item) => sum + item[key], 0);
}
