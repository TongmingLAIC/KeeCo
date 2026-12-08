import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { Activity, Coins, Hash, RotateCw } from 'lucide-react';
import {
  ApiError,
  usageApi,
  type UsageTotals,
  type UsageBreakdown,
  type UsageSummary,
  type UsageTrendPoint
} from '@keeco/shared/api';
import { originalCurrencyAmount } from '@keeco/shared/format';
import { usePlatformUsage } from '@keeco/shared/hooks';
import {
  Button,
  ContentState,
  InlineTabs,
  Modal,
  Select,
  Skeleton,
  Table
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ChartCanvas,
  ProPageContainer,
  UsageNaturalPeriodControl,
  UsageInsightExportButton,
  buildUsageCallVolumeQueryParams,
  type UsageCallVolumePeriod
} from '@keeco/components/advanced';
import { PageActionsSlot, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { rebaseAdminHref, withRouteQuery } from '../../routing';
import { PLATFORM_USAGE_INSIGHT_SECTIONS as sections } from '../shared/UsageInsightHelpers';
import './PlatformUsagePage.css';

type Metric = 'tokens' | 'cost' | 'requests';
type Group = 'byTenant' | 'byProvider' | 'byApiKey';
const groups: Record<Group, string> = {
  byTenant: '企业',
  byProvider: '供应商',
  byApiKey: 'API Key'
};
const unattributed: Record<Group, string> = {
  byTenant: '未归属企业',
  byProvider: '未归属供应商',
  byApiKey: '未归属 API Key'
};
const defaults: Record<Metric, Group> = {
  tokens: 'byTenant',
  cost: 'byProvider',
  requests: 'byApiKey'
};
const metricTabs: Array<{ key: Metric; label: string }> = [
  { key: 'tokens', label: 'Token 用量' },
  { key: 'cost', label: '费用' },
  { key: 'requests', label: '请求数' }
];
const numbers = new Intl.NumberFormat('zh-CN');
function amount(row: UsageTotals, code: string) {
  const item = row.costByCurrency?.find((c) => c.currency === code);
  return item
    ? originalCurrencyAmount(item)
        .replace(/(\.\d*?)0+$/, '$1')
        .replace(/\.$/, '')
    : undefined;
}
function params(period: UsageCallVolumePeriod, date: Date) {
  const range = buildUsageCallVolumeQueryParams(period, date, undefined, sections);
  // Picker dates are calendar values. Use Shanghai midnight regardless of the browser timezone.
  const calendar = (iso: string) => {
    const d = new Date(iso);
    return new Date(
      Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - 8 * 3600000
    ).toISOString();
  };
  return {
    ...range,
    from: calendar(range.from!),
    to: calendar(range.to!),
    interval: period === 'year' ? ('month' as const) : range.interval
  };
}
function exportData(data: UsageSummary) {
  const trend = data.trend ?? [];
  return {
    ledger: { from: data.from, to: data.to, meta: data.meta },
    summary: {
      ...data.totals,
      successCount: trend.reduce((a, p) => a + p.successCount, 0),
      failureCount: trend.reduce((a, p) => a + p.failureCount, 0)
    },
    trend,
    breakdown: data.byTenant,
    modelBreakdown: data.byProvider,
    apiKeyBreakdown: data.byApiKey
  };
}
export default function PlatformUsagePage() {
  const { pathname } = useLocation();
  const [query, write] = useSearchParams();
  const change = (next: Record<string, string>) =>
    write(
      (current) => {
        const copy = new URLSearchParams(current);
        for (const [key, value] of Object.entries(next)) copy.set(key, value);
        return copy;
      },
      { replace: true }
    );
  const requested = query.get('metric');
  const metric: Metric = requested === 'cost' || requested === 'requests' ? requested : 'tokens';
  const g = query.get('group');
  const group: Group =
    g === 'byTenant' || g === 'byProvider' || g === 'byApiKey' ? g : defaults[metric];
  const p = query.get('period');
  const period: UsageCallVolumePeriod = p === 'day' || p === 'month' || p === 'year' ? p : 'week';
  const day =
    query.get('date') ??
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  const parsed = new Date(day + 'T12:00:00');
  const date = Number.isFinite(+parsed) ? parsed : new Date();
  const [cache, setCache] = useState(false);
  const result = usePlatformUsage(params(period, date), { retry: false, staleTime: 60000 });
  const denied = result.error?.status === 401 || result.error?.status === 403;
  const data = denied ? undefined : result.data,
    t = data?.totals,
    trend = data?.trend ?? [],
    codes = t?.costByCurrency?.map((c) => c.currency) ?? [];
  const currency = codes.find((c) => c === query.get('currency')) ?? codes[0];
  const incomplete = data?.meta?.healthStatus === 'degraded';
  const summary = data ? exportData(data) : undefined;
  const number = numbers.format;
  const counts = summary?.summary;
  const otherResults = counts ? counts.requestCount - counts.successCount - counts.failureCount : 0;
  const outcomes = counts
    ? [
        `成功 ${number(counts.successCount)}`,
        `失败 ${number(counts.failureCount)}`,
        ...(otherResults > 0 ? [`其他结果 ${number(otherResults)}`] : [])
      ].join(' · ')
    : '—';
  const cost = t
    ? codes.map((code) => code + ' ' + amount(t, code)).join(' · ') ||
      (t.requestCount ? '未计价' : '无用量')
    : '';
  // The distribution applies to every view, so an explicit choice survives view
  // switches; the per-view default only fills an absent parameter.
  const choose = (value: Metric) => change({ metric: value });
  const chartSeries = (name: string, read: (point: UsageTrendPoint) => number | null) => ({
    type: 'bar',
    stack: 'total',
    name,
    barMaxWidth: 40,
    data: trend.map(read)
  });
  const series =
    metric === 'tokens'
      ? [chartSeries('输入', (p) => p.promptTokens), chartSeries('输出', (p) => p.completionTokens)]
      : metric === 'cost'
        ? [
            chartSeries(currency ?? '原币金额', (p) =>
              currency && amount(p, currency) !== undefined ? Number(amount(p, currency)) : null
            )
          ]
        : [
            chartSeries('成功', (p) => p.successCount),
            chartSeries('失败', (p) => p.failureCount),
            ...(trend.some((p) => p.requestCount - p.successCount - p.failureCount > 0)
              ? [chartSeries('其他结果', (p) => p.requestCount - p.successCount - p.failureCount)]
              : [])
          ];
  const granularity = period === 'day' ? '按小时' : period === 'year' ? '按月' : '按日';
  const yAxisName =
    metric === 'tokens' ? 'Tokens' : metric === 'requests' ? '次' : (currency ?? '');
  const rows = [...(data?.[group] ?? [])].sort((a, b) =>
    metric === 'tokens'
      ? b.totalTokens - a.totalTokens
      : metric === 'requests'
        ? b.requestCount - a.requestCount
        : Number(amount(b, currency ?? '') ?? 0) - Number(amount(a, currency ?? '') ?? 0)
  );
  const retry = () => void result.refetch();
  const generatedAt = data?.meta?.generatedAt ? new Date(data.meta.generatedAt) : null;
  const tenantHref = (id: string) =>
    rebaseAdminHref(withRouteQuery('/center/workspaces', { detail: id }), pathname);
  return (
    <ProPageContainer surface="admin">
      <div className="platform-usage">
        <PageHeader
          title="平台用量分析"
          description="按自然周期查看全平台的 Token、费用与请求数，并按企业、供应商或 API Key 拆分。"
          meta={
            generatedAt && Number.isFinite(generatedAt.getTime()) ? (
              <span>更新于 {generatedAt.toLocaleTimeString('zh-CN', { hour12: false })}</span>
            ) : undefined
          }
          actions={
            <>
              <Button
                icon={<RotateCw size={14} aria-hidden />}
                loading={result.isFetching}
                onClick={retry}
              >
                刷新
              </Button>
              {summary && (
                <UsageInsightExportButton
                  subject={{ scope: 'platform', type: 'platform', name: '全平台' }}
                  period={period}
                  anchorDate={date}
                  {...summary}
                  breakdownTitle="企业分布"
                  modelBreakdownTitle="供应商分布"
                  apiKeyBreakdownTitle="API Key 分布"
                  refreshBeforeExport
                  fetchInsight={async (selectedPeriod, selectedDate) => {
                    const range = params(selectedPeriod, selectedDate);
                    if (range.from === data?.from && range.to === data?.to) {
                      const refreshed = await result.refetch({ throwOnError: true });
                      return exportData(refreshed.data!);
                    }
                    try {
                      return exportData(await usageApi.platformStatistics(range));
                    } catch (error) {
                      if (
                        error instanceof ApiError &&
                        (error.status === 401 || error.status === 403)
                      )
                        await result.refetch();
                      throw error;
                    }
                  }}
                />
              )}
            </>
          }
        >
          <div className="platform-usage-period">
            <UsageNaturalPeriodControl
              period={period}
              anchorDate={date}
              onPeriodChange={(v) => change({ period: v })}
              onAnchorDateChange={(d) =>
                change({
                  date: [
                    d.getFullYear(),
                    String(d.getMonth() + 1).padStart(2, '0'),
                    String(d.getDate()).padStart(2, '0')
                  ].join('-')
                })
              }
              variant="toolbar"
            />
            <PageActionsSlot />
          </div>
        </PageHeader>
        {result.error && data && (
          <StatusNotice as="div" tone="error" role="alert" className="platform-usage-feedback">
            <span>刷新失败，当前显示上次读取的结果。</span>
            <Button type="link" loading={result.isFetching} onClick={retry}>
              重试
            </Button>
          </StatusNotice>
        )}
        {result.error && !data ? (
          <PagePanel>
            <ContentState
              tone={denied ? 'warning' : 'error'}
              title={denied ? '无权查看平台用量' : '平台用量读取失败'}
              description={result.error.message}
              actions={
                !denied && (
                  <Button loading={result.isFetching} onClick={retry}>
                    重试
                  </Button>
                )
              }
            />
          </PagePanel>
        ) : !data || !t ? (
          <PagePanel>
            <div role="status" aria-label="正在读取平台用量">
              <Skeleton active paragraph={{ rows: 6 }} />
            </div>
          </PagePanel>
        ) : (
          <>
            {incomplete && (
              <StatusNotice
                as="div"
                tone="warning"
                role="status"
                className="platform-usage-feedback"
              >
                <span>
                  <strong>部分用量尚未完整汇总：</strong>
                  {[
                    `待投递 ${data.meta?.pendingDeliveryEvents ?? 0} 次`,
                    `缺少用量证据 ${t.missingUsageRequestCount ?? 0} 次`,
                    `未计价 ${t.unpricedRequestCount ?? 0} 次`,
                    `缺少汇率 ${t.unconvertedRequestCount ?? 0} 次`
                  ].join(' · ')}
                </span>
              </StatusNotice>
            )}
            <MetricGrid label="平台用量概况">
              <MetricCard
                label={t.missingUsageRequestCount ? '已记录 Token' : 'Token 用量'}
                icon={Hash}
                value={number(t.totalTokens)}
                meta={`输入 ${number(t.promptTokens)} · 输出 ${number(t.completionTokens)}`}
              />
              <MetricCard
                label="费用"
                icon={Coins}
                value={cost}
                meta={
                  t.unpricedRequestCount
                    ? `已知原币小计 · 未计价 ${number(t.unpricedRequestCount)} 次`
                    : '按原始币种分别展示'
                }
              />
              <MetricCard
                label="请求数"
                icon={Activity}
                tone="primary"
                value={number(t.requestCount)}
                unit="次"
                meta={outcomes}
              />
            </MetricGrid>
            <PagePanel
              title="用量趋势"
              description={`${granularity} · UTC+8`}
              className="platform-usage-trend"
              extra={
                <>
                  {metric === 'tokens' && <Button onClick={() => setCache(true)}>缓存明细</Button>}
                  {metric === 'cost' && codes.length > 1 && (
                    <Select
                      aria-label="费用币种"
                      className="platform-usage-currency"
                      value={currency}
                      options={codes.map((value) => ({ value, label: value }))}
                      onChange={(currency) => change({ currency })}
                    />
                  )}
                </>
              }
            >
              <InlineTabs
                aria-label="趋势指标"
                activeKey={metric}
                items={metricTabs}
                onChange={(key) => choose(key as Metric)}
              />
              {trend.length && (metric !== 'cost' || currency) ? (
                <ChartCanvas
                  ariaLabel="按上海时间统计的用量趋势"
                  option={{
                    aria: { enabled: true },
                    tooltip: { trigger: 'axis' },
                    legend: { top: 0, right: 0 },
                    grid: { top: 44, left: 12, right: 12, bottom: 24, containLabel: true },
                    xAxis: {
                      type: 'category',
                      data: trend.map((p) => bucketLabel(p.bucket, period))
                    },
                    yAxis: {
                      type: 'value',
                      name: yAxisName,
                      // Counts stay on integer ticks; costs keep fractional steps.
                      ...(metric === 'cost' ? {} : { minInterval: 1 })
                    },
                    series
                  }}
                />
              ) : (
                <ContentState
                  title={
                    metric === 'cost' && t.requestCount
                      ? '暂无已计价金额'
                      : '所选周期暂无已记录用量'
                  }
                  description={
                    metric === 'cost' && t.requestCount
                      ? '请求尚未计价，计价完成后显示费用趋势。'
                      : '切换到其他周期查看。'
                  }
                />
              )}
            </PagePanel>
            <PagePanel
              title="用量分布"
              description={[
                `共 ${rows.length} 项`,
                metric === 'cost' && codes.length > 1 ? '各币种金额独立合计，互不相加' : '',
                group === 'byApiKey' ? '计量记录未提供 API Key 归因' : ''
              ]
                .filter(Boolean)
                .join(' · ')}
              flush
            >
              <div className="platform-usage-tabs">
                <InlineTabs
                  aria-label="分布维度"
                  activeKey={group}
                  onChange={(group) => change({ group })}
                  items={Object.entries(groups).map(([key, name]) => ({ key, label: name }))}
                />
              </div>
              <Table<UsageBreakdown>
                rowKey="id"
                scroll={{ x: 600 }}
                dataSource={rows}
                pagination={rows.length > 20 ? { pageSize: 20 } : false}
                locale={{ emptyText: '所选周期暂无分布记录' }}
                columns={[
                  {
                    title: groups[group],
                    dataIndex: 'label',
                    render: (label: string | null, row) =>
                      group === 'byTenant' && label ? (
                        <Link className="platform-usage-link" to={tenantHref(row.id)}>
                          {label}
                        </Link>
                      ) : (
                        (label ?? unattributed[group])
                      )
                  },
                  { title: 'Token 用量', align: 'right', dataIndex: 'totalTokens', render: number },
                  { title: '请求数', align: 'right', dataIndex: 'requestCount', render: number },
                  ...codes.map((code) => ({
                    title: '费用 · ' + code,
                    align: 'right' as const,
                    render: (_: unknown, r: UsageBreakdown) => amount(r, code) ?? '—'
                  })),
                  ...(t.unpricedRequestCount
                    ? [
                        {
                          title: '未计价请求',
                          align: 'right' as const,
                          dataIndex: 'unpricedRequestCount'
                        }
                      ]
                    : [])
                ]}
              />
            </PagePanel>
            <Modal
              open={cache}
              title="缓存明细"
              footer={null}
              onCancel={() => setCache(false)}
              overlaySize="compact"
            >
              <dl className="platform-usage-facts">
                {[
                  ['隐式命中', t.implicitCacheHitTokens],
                  ['显式读取', t.explicitCacheReadTokens],
                  ['显式创建', t.explicitCacheCreateTokens]
                ].map(([name, value]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{number(Number(value))} Token</dd>
                  </div>
                ))}
              </dl>
              {Boolean(t.missingUsageRequestCount) && (
                <p className="platform-usage-note">
                  已记录用量，{t.missingUsageRequestCount} 次请求缺少计量。
                </p>
              )}
            </Modal>
          </>
        )}
      </div>
    </ProPageContainer>
  );
}

/** Day buckets read as times; week and month buckets as dates; year buckets as months. */
function bucketLabel(bucket: string, period: UsageCallVolumePeriod) {
  if (period === 'day') return bucket.slice(11, 16);
  if (period === 'year') return bucket.slice(0, 7);
  return bucket.slice(5, 10).replace('-', '/');
}
