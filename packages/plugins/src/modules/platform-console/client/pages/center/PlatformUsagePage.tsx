import { useState } from 'react';
import { formatSuccessPercent } from './platform-success-percent';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ChevronRight, CircleCheck, RotateCw } from 'lucide-react';
import {
  ApiError,
  usageApi,
  type UsageTotals,
  type UsageBreakdown,
  type UsageSummary
} from '@keeco/shared/api';
import {
  formatFullDateTime,
  formatMillisecondsAsSeconds,
  formatTokens,
  originalCurrencyAmount
} from '@keeco/shared/format';
import { usePlatformUsage } from '@keeco/shared/hooks';
import { Button, ContentState, Disclosure, Modal, Select, Skeleton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  DataTable,
  ProPageContainer,
  UsageNaturalPeriodControl,
  buildUsageCallVolumeQueryParams,
  formatUsageInsightExportPeriodCaption,
  type DataTableProps,
  type UsageCallVolumePeriod
} from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { usageMetricIcons } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisMetrics';
import { rebaseAdminHref, withRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { PLATFORM_USAGE_INSIGHT_SECTIONS as sections } from '@keeco/plugins/libraries/console/client/pages/shared/UsageInsightHelpers';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import { EnterpriseUsageTrend } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/EnterpriseUsageTrend';
import { formatDuration } from '../ops/services/service-metric';
import { PlatformUsageDetail, UsageMetricTabs, usageRangeCaption } from './PlatformUsageDetail';
import { PlatformUsageExport, UsageDialogTitle } from './PlatformUsageExport';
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
const numbers = new Intl.NumberFormat('zh-CN');
function amount(row: UsageTotals, code: string) {
  const item = row.costByCurrency?.find((c) => c.currency === code);
  return item
    ? originalCurrencyAmount(item)
        .replace(/(\.\d*?)0+$/, '$1')
        .replace(/\.$/, '')
    : undefined;
}
function displayCost(row: UsageTotals, code: string) {
  const value = amount(row, code);
  if (value === undefined) return '—';
  const prefix = code === 'CNY' ? '¥' : code === 'USD' ? '$' : code + ' ';
  const [integer = '', fraction] = value.split('.');
  return prefix + integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fraction ? '.' + fraction : '');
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
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const [query, write] = useSearchParams();
  const change = (next: Record<string, string>) =>
    write(
      (current) => {
        const copy = new URLSearchParams(current);
        for (const [key, value] of Object.entries(next)) {
          if (value) copy.set(key, value);
          else copy.delete(key);
        }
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
  const period: UsageCallVolumePeriod = p === 'day' || p === 'week' || p === 'year' ? p : 'month';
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
  const tenantId = query.get('usage_tenant');
  const rangeFor = (period: UsageCallVolumePeriod, date: Date) => ({
    ...params(period, date),
    ...(tenantId ? { tenantId } : {})
  });
  const result = usePlatformUsage(rangeFor(period, date), { retry: false, staleTime: 60000 });
  const denied = result.error?.status === 401 || result.error?.status === 403;
  const data = denied ? undefined : result.data,
    t = data?.totals,
    trend = data?.trend ?? [],
    codes = t?.costByCurrency?.map((c) => c.currency) ?? [];
  const currency = codes.find((c) => c === query.get('currency')) ?? codes[0];
  // A delivery failure also leaves usage incomplete, even when the server's
  // healthStatus only reacts to pending deliveries.
  const incomplete =
    data?.meta?.healthStatus === 'degraded' || (data?.meta?.failedDeliveryEvents ?? 0) > 0;
  const summary = data ? exportData(data) : undefined;
  const number = numbers.format;
  const counts = summary?.summary;
  const cost = t
    ? codes.map((code) => displayCost(t, code)).join(' · ') ||
      (t.requestCount ? '未计价' : '无用量')
    : '';
  const detail = metric !== 'tokens';
  const enterpriseUsage = rebaseAdminHref(
    withRouteQuery('/center/workspaces', {
      view: 'analysis',
      usage_month: [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0')].join('-'),
      usage_tenant: tenantId
    }),
    pathname
  );
  const choose = (value: Metric) => {
    if (value === metric) return;
    if (!detail) navigate(withRouteQuery(pathname + search, { metric: value }));
    else if (value === 'tokens') navigate(enterpriseUsage);
    else change({ metric: value });
  };
  const goBack = () => change({ metric: '', view: '' });
  const periodCaption = formatUsageInsightExportPeriodCaption(period, date);
  const inTenThousands = metric === 'tokens' && trend.some((p) => p.totalTokens >= 10000);
  const chart = trend.map((point) => {
    const x = bucketLabel(point.bucket, period);
    if (metric === 'tokens')
      return {
        x,
        y: point.totalTokens / (inTenThousands ? 10000 : 1),
        display: number(point.totalTokens / (inTenThousands ? 10000 : 1)),
        detail: `输入 ${number(point.promptTokens)} · 输出 ${number(point.completionTokens)}`
      };
    if (metric === 'cost') {
      const value = currency ? amount(point, currency) : undefined;
      return {
        x,
        y: value !== undefined ? Number(value) : null,
        display: currency ? displayCost(point, currency) : '—'
      };
    }
    const other = point.requestCount - point.successCount - point.failureCount;
    return {
      x,
      y: point.requestCount,
      detail:
        `成功 ${number(point.successCount)} · 失败 ${number(point.failureCount)}` +
        (other > 0 ? ` · 其他结果 ${number(other)}` : '') +
        (point.activeUserCount != null ? ` · 活跃 ${number(point.activeUserCount)} 人` : '') +
        (point.latencyP50Ms != null
          ? ` · P50 ${formatMillisecondsAsSeconds(point.latencyP50Ms)}`
          : '') +
        (point.latencyP95Ms != null
          ? ` · P95 ${formatMillisecondsAsSeconds(point.latencyP95Ms)}`
          : '')
    };
  });
  const rows = [...(data?.[group] ?? [])].sort((a, b) =>
    metric === 'tokens'
      ? b.totalTokens - a.totalTokens
      : metric === 'requests'
        ? b.requestCount - a.requestCount
        : Number(amount(b, currency ?? '') ?? 0) - Number(amount(a, currency ?? '') ?? 0)
  );
  const retry = () => void result.refetch();
  const generatedAt = data?.meta?.generatedAt ? new Date(data.meta.generatedAt) : null;
  const tenantList = rebaseAdminHref('/center/workspaces', pathname);
  const tenantHref = (id: string) => withRouteQuery(tenantList, { detail: id });

  const subject = tenantId
    ? data?.byTenant?.find((row) => row.id === tenantId)?.label || '所选企业'
    : '全平台';
  const title =
    metric === 'cost'
      ? groups[group] + '费用分布'
      : metric === 'requests'
        ? groups[group] + ' 请求分布'
        : groups[group] + '用量分布';
  const toolbar = (
    <>
      {tenantId && (
        <Button type="link" onClick={() => change({ usage_tenant: '' })}>
          全部企业
        </Button>
      )}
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
        variant="picker"
      />

      <Select
        aria-label="分布维度"
        className="platform-usage-filter"
        value={group}
        onChange={(group) => change({ group })}
        options={Object.entries(groups).map(([value, label]) => ({ value, label }))}
      />
      {codes.length > 1 && (
        <Select
          aria-label="费用币种"
          className="platform-usage-filter"
          value={currency}
          options={codes.map((value) => ({ value, label: value }))}
          onChange={(currency) => change({ currency })}
        />
      )}
      <Button
        type="text"
        aria-label="刷新"
        title={
          generatedAt && Number.isFinite(+generatedAt)
            ? '更新于 ' + generatedAt.toLocaleTimeString('zh-CN', { hour12: false })
            : '刷新'
        }
        icon={<RotateCw size={16} aria-hidden />}
        loading={result.isFetching}
        onClick={retry}
      />
    </>
  );
  const actions = (
    <>
      <Button
        color={detail ? 'default' : 'primary'}
        variant="filled"
        onClick={() => setCache(true)}
      >
        缓存明细{detail && <ChevronRight size={16} aria-hidden />}
      </Button>
      {!detail && <UsageMetricTabs metric={metric} onChange={choose} />}
      {summary && (
        <PlatformUsageExport
          subject={{ scope: 'platform', type: 'platform', name: subject }}
          compact={detail}
          onDownloaded={() => navigate(withRouteQuery(pathname + search, { view: 'download' }))}
          period={period}
          anchorDate={date}
          {...summary}
          breakdownTitle="企业分布"
          modelBreakdownTitle="供应商分布"
          apiKeyBreakdownTitle="API Key 分布"
          refreshBeforeExport
          fetchInsight={async (selectedPeriod, selectedDate) => {
            const range = rangeFor(selectedPeriod, selectedDate);
            if (range.from === data?.from && range.to === data?.to) {
              const refreshed = await result.refetch({ throwOnError: true });
              return exportData(refreshed.data!);
            }
            try {
              return exportData(await usageApi.platformStatistics(range));
            } catch (error) {
              if (error instanceof ApiError && (error.status === 401 || error.status === 403))
                await result.refetch();
              throw error;
            }
          }}
        />
      )}
    </>
  );
  const usageChart =
    trend.length && (metric !== 'cost' || currency) ? (
      <EnterpriseUsageTrend
        data={chart}
        metric={metric}
        label={
          metric === 'tokens' ? 'Token 用量' : metric === 'cost' ? '费用 · ' + currency : '请求数'
        }
      />
    ) : (
      <ContentState
        title={metric === 'cost' && t?.requestCount ? '暂无已计价金额' : '所选周期暂无已记录用量'}
        description={
          metric === 'cost' && t?.requestCount
            ? '请求尚未计价，计价完成后显示费用趋势。'
            : '切换到其他周期查看。'
        }
      />
    );
  const onlyUnattributed =
    group === 'byApiKey' &&
    rows.length > 0 &&
    rows.every((row) => row.id === 'usage:unattributed-api-key');
  const columns: NonNullable<DataTableProps<UsageBreakdown>['columns']> = [
    {
      title: groups[group],
      dataIndex: 'label',
      width: detail ? '26%' : '27.3%',
      render: (label, row) =>
        group === 'byTenant' && label ? (
          <Link className="platform-usage-link" to={tenantHref(row.id)}>
            {label}
          </Link>
        ) : (
          <strong className="platform-usage-link">{label || unattributed[group]}</strong>
        )
    }
  ];
  const fee = {
    title: detail && currency ? '费用 · ' + currency : '费用',
    render: (_: unknown, row: UsageBreakdown) =>
      detail && currency
        ? displayCost(row, currency)
        : codes.map((code) => displayCost(row, code)).join(' · ') || '—'
  };
  if (metric === 'cost') columns.push(fee);
  // Only the by-tenant distribution carries a distinct caller count.
  if (group === 'byTenant')
    columns.push({
      title: '活跃用户',
      render: (_: unknown, row: UsageBreakdown & { activeUserCount?: number }) =>
        row.activeUserCount == null ? '—' : `${row.activeUserCount.toLocaleString()} 人`
    });
  columns.push({ title: '请求数', dataIndex: 'requestCount', render: number });
  if (metric !== 'cost')
    columns.push(
      {
        title: 'Token 用量',
        dataIndex: 'totalTokens',
        render: (value: number) => <span title={number(value)}>{formatTokens(value)}</span>
      },
      fee
    );
  if (metric === 'cost' || t?.unpricedRequestCount)
    columns.push({
      title: '未计价',
      dataIndex: 'unpricedRequestCount',
      render: (count?: number) => number(count ?? 0)
    });
  const showTenantAction = !detail && group === 'byTenant';
  if (showTenantAction)
    columns.push({
      title: <span>操作</span>,
      width: '19%',
      render: (_, row) => (row.label ? <Link to={tenantHref(row.id)}>查看明细</Link> : '—')
    });
  const table = (
    <>
      {onlyUnattributed && <StatusNotice>计量记录未提供 API Key 归因</StatusNotice>}
      <DataTable<UsageBreakdown>
        key={group}
        rowKey="id"
        zebra={false}
        sticky={false}
        scroll={{ x: detail ? 490 : 610 }}
        dataSource={rows}
        onRow={(row) =>
          showTenantAction && row.label
            ? {
                className: 'platform-usage-tenant-row',
                onClick: (event) => {
                  if (
                    (event.target instanceof Element && event.target.closest('a')) ||
                    window.getSelection()?.toString()
                  )
                    return;
                  navigate(tenantList);
                }
              }
            : {}
        }
        pagination={{ pageSize: 20, hideOnSinglePage: true }}
        locale={{ emptyText: '所选周期暂无分布记录' }}
        columns={columns}
      />
    </>
  );
  if (query.get('view') === 'download')
    return (
      <ProPageContainer surface="admin">
        <PagePanel className="platform-report-result" flush>
          <ContentState
            layout="fill"
            title="文件已开始下载"
            description="若没有收到文件，请允许浏览器下载后重试。"
            icon={<CircleCheck size={34} aria-hidden />}
            actions={
              <Button type="primary" onClick={goBack}>
                返回用量分析
              </Button>
            }
          />
        </PagePanel>
      </ProPageContainer>
    );
  return (
    <ProPageContainer surface="admin">
      <div className="platform-usage keeco-toolbar-options">
        {!detail && <PageHeader title="平台用量分析" />}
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
                    `投递失败 ${data.meta?.failedDeliveryEvents ?? 0} 次`,
                    ...((data.meta?.sourceLagSeconds ?? 0) > 0
                      ? [`数据滞后 ${formatDuration(data.meta?.sourceLagSeconds)}`]
                      : []),
                    ...(data.meta?.lastSuccessfulEventAt
                      ? [`最后成功归集 ${formatFullDateTime(data.meta.lastSuccessfulEventAt)}`]
                      : []),
                    `缺少用量证据 ${t.missingUsageRequestCount ?? 0} 次`,
                    `未计价 ${t.unpricedRequestCount ?? 0} 次`,
                    `缺少汇率 ${t.unconvertedRequestCount ?? 0} 次`
                  ].join(' · ')}
                </span>
              </StatusNotice>
            )}
            {detail ? (
              <>
                <PlatformUsageDetail
                  metric={metric}
                  title={title}
                  range={
                    usageRangeCaption(data, periodCaption) +
                    ' · 上海时间' +
                    (tenantId ? ' · ' + subject : '')
                  }
                  controls={toolbar}
                  onChange={choose}
                  footer={
                    <>
                      <Button color="primary" variant="filled" onClick={goBack}>
                        返回用量分析
                      </Button>
                      <ManagementRouteButton type="primary" to={enterpriseUsage}>
                        查看企业
                      </ManagementRouteButton>
                    </>
                  }
                  facts={
                    metric === 'cost'
                      ? [
                          ['计价币种', currency ?? '—'],
                          ['已计价', currency ? displayCost(t, currency) : '—'],
                          ['请求数', number(t.requestCount)],
                          ['未计价请求', number(t.unpricedRequestCount ?? 0)]
                        ]
                      : [
                          ['请求数', number(t.requestCount)],
                          ['成功请求', counts ? number(counts.successCount) : '—'],
                          [
                            '成功率',
                            counts && t.requestCount
                              ? formatSuccessPercent(counts.successCount, t.requestCount)
                              : '—'
                          ]
                        ]
                  }
                  actions={actions}
                >
                  {table}
                </PlatformUsageDetail>
                <Disclosure>
                  <Disclosure.Summary>用量趋势</Disclosure.Summary>
                  {usageChart}
                </Disclosure>
              </>
            ) : (
              <>
                <MetricGrid label="平台用量概况">
                  <MetricCard
                    label={t.missingUsageRequestCount ? '已记录 Token' : 'Token 用量'}
                    icon={usageMetricIcons.tokens}
                    value={formatTokens(t.totalTokens)}
                    meta={`输入 ${formatTokens(t.promptTokens)} · 输出 ${formatTokens(t.completionTokens)}`}
                  />
                  <MetricCard
                    label="费用"
                    icon={usageMetricIcons.cost}
                    value={cost}
                    to={withRouteQuery(pathname + search, { metric: 'cost' })}
                    meta={
                      t.unpricedRequestCount
                        ? `已知原币小计 · 未计价 ${number(t.unpricedRequestCount)} 次`
                        : codes.length > 1
                          ? '按原始币种分别展示'
                          : codes.length
                            ? '已计价'
                            : '暂无已计价金额'
                    }
                  />
                  <MetricCard
                    label="请求数"
                    icon={usageMetricIcons.requests}
                    value={number(t.requestCount)}
                    to={withRouteQuery(pathname + search, { metric: 'requests' })}
                    meta={counts && `其中 ${number(counts.successCount)} 次成功`}
                  />
                </MetricGrid>
                <PagePanel
                  title={`${tenantId ? subject : '平台用量'} · ${inTenThousands ? '万 ' : ''}Token`}
                  className="platform-usage-trend"
                  extra={actions}
                  role="tabpanel"
                  id="platform-usage-panel"
                >
                  {usageChart}
                </PagePanel>
                <PagePanel
                  title={title}
                  className="platform-usage-distribution"
                  extra={toolbar}
                  flush
                >
                  {table}
                </PagePanel>
              </>
            )}
            <Modal
              centered
              open={cache}
              title={<UsageDialogTitle title="缓存明细" />}
              onCancel={() => setCache(false)}
              onOk={() => setCache(false)}
              okText="完成"
              cancelText="取消"
              cancelButtonProps={{ color: 'primary', variant: 'filled' }}
              overlaySize="prompt"
              className="platform-usage-modal"
            >
              <p className="platform-usage-note">
                {periodCaption} · {subject}
              </p>
              <dl className="platform-fields platform-usage-facts">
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

function bucketLabel(bucket: string, period: UsageCallVolumePeriod) {
  if (period === 'day') return bucket.slice(11, 16);
  if (period === 'year') return bucket.slice(0, 7);
  return bucket.slice(5, 10).replace('-', '/');
}
