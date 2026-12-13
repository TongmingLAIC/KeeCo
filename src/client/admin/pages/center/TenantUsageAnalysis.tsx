import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { Activity, Building2, Coins, Hash } from 'lucide-react';
import { Button, ContentState, InlineTabs, Input, Select, Skeleton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { DataTable } from '@keeco/components';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { usePlatformUsage, useTenants } from '@keeco/shared/hooks';
import type { UsageBreakdown, UsageTotals } from '@keeco/shared/api';
import { formatTokens, formatYuan } from '@keeco/shared/domain';
import { withRouteQuery } from '../../routing';
import { HomeUsageTrend } from '../shared/analysis/HomeUsageTrend';
import { type AnalysisTrendMetric } from '../shared/analysis/analysisMetrics';
import { PLATFORM_TENANT_ANALYSIS_SECTIONS } from '../shared/UsageInsightHelpers';
import './TenantUsageAnalysis.css';

const MONTH = 'usage_month';
const TENANT = 'usage_tenant';

function hasCompleteCost(value?: UsageTotals) {
  return Boolean(
    value &&
    !value.unpricedRequestCount &&
    !value.unconvertedRequestCount &&
    (!value.pricingStatus || value.pricingStatus === 'complete') &&
    value.cost != null &&
    String(value.cost).trim() &&
    Number.isFinite(Number(value.cost))
  );
}
function tokenText(value: UsageTotals) {
  return value.missingUsageRequestCount
    ? 'Token 计量不完整'
    : formatTokens(value.totalTokens, 'en');
}
function costText(value: UsageTotals | undefined) {
  return hasCompleteCost(value) ? formatYuan(Number(value?.cost)) : '费用未完整计价';
}
function currentMonth() {
  return new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    timeZone: 'Asia/Shanghai'
  }).format(new Date());
}

export function TenantUsageAnalysis({ onBack }: { onBack: () => void }) {
  const { pathname, search } = useLocation();
  const [params, setParams] = useSearchParams();
  const requestedMonth = params.get(MONTH) ?? '';
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth) ? requestedMonth : currentMonth();
  const tenantId = params.get(TENANT) ?? '';
  const [metric, setMetric] = useState<AnalysisTrendMetric>('tokens');
  const usage = usePlatformUsage(
    {
      month,
      interval: 'day',
      sections: PLATFORM_TENANT_ANALYSIS_SECTIONS,
      ...(tenantId ? { tenantId } : {})
    },
    { retry: false }
  );
  const tenants = useTenants();
  const update = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const scoped = Boolean(tenantId);
  const filtered = scoped || month !== currentMonth();
  const clearFilters = () => {
    const next = new URLSearchParams(params);
    next.delete(MONTH);
    next.delete(TENANT);
    setParams(next, { replace: true });
  };
  const selectedTenant = scoped ? tenants.data?.find((t) => t.id === tenantId) : undefined;
  const denied = usage.error?.status === 401 || usage.error?.status === 403;
  const data = denied ? undefined : usage.data;
  const summary = data?.totals;
  const tenantsReadable =
    tenants.data && tenants.error?.status !== 401 && tenants.error?.status !== 403;
  const points = data?.trend;
  const pendingOnly = Boolean(data?.meta?.hasMissingEvents && summary?.requestCount === 0);
  const missingCost = metric === 'cost' && points?.some((row) => !hasCompleteCost(row));
  const missingTokens = metric === 'tokens' && points?.some((row) => row.missingUsageRequestCount);
  const charts = points?.map((point) => ({
    x: point.bucket.slice(5, 10).replace('-', '/'),
    y:
      metric === 'tokens'
        ? point.totalTokens
        : metric === 'requests'
          ? point.requestCount
          : Number(point.cost)
  }));
  const scopeLabel = scoped ? '该企业' : '';
  // The enterprise drawer opens over this view, so closing it returns to the same month and scope.
  const tenantHref = (id: string) => withRouteQuery(pathname + search, { detail: id });
  const firstRead = usage.isLoading;
  const metricMeta = usage.error ? (denied ? '无权查看企业用量' : '用量读取失败') : month;
  const active = tenants.data?.filter((t) => t.status === 'active').length ?? 0;
  const suspended = tenants.data?.filter((t) => t.status === 'suspended').length ?? 0;

  return (
    <div className="platform-tenant-usage">
      <PageHeader
        title="企业用量分析"
        description="按月份对比各企业的 Token、费用与调用次数。"
        back={{ label: '返回企业列表', onBack }}
        actions={
          <div className="platform-tenant-usage-filters">
            <Input
              type="month"
              aria-label="统计月份"
              value={month}
              max={currentMonth()}
              onChange={(event) => {
                if (/^\d{4}-(0[1-9]|1[0-2])$/.test(event.target.value))
                  update(MONTH, event.target.value === currentMonth() ? '' : event.target.value);
              }}
            />
            <Select
              aria-label="企业范围"
              className="platform-tenant-usage-tenant"
              showSearch
              optionFilterProp="label"
              value={tenantId}
              options={[
                { value: '', label: '全部企业' },
                ...(tenants.data ?? []).map((tenant) => ({
                  value: tenant.id,
                  label: tenant.name
                }))
              ]}
              onChange={(value: string) => update(TENANT, value)}
            />
            {filtered && (
              <Button type="text" onClick={clearFilters}>
                清除筛选
              </Button>
            )}
          </div>
        }
      />
      {tenants.error && (
        <StatusNotice as="div" tone="error" role="alert" className="platform-tenant-usage-feedback">
          <span>企业列表读取失败，企业筛选和状态暂不可用。</span>
          <Button type="link" onClick={() => void tenants.refetch()}>
            重试
          </Button>
        </StatusNotice>
      )}
      <MetricGrid label="企业用量概况">
        <MetricCard
          label="Token"
          icon={Hash}
          loading={firstRead}
          unavailable={!summary || pendingOnly || Boolean(summary.missingUsageRequestCount)}
          value={summary && formatTokens(summary.totalTokens, 'en')}
          meta={summary?.missingUsageRequestCount ? 'Token 计量不完整' : metricMeta}
        />
        <MetricCard
          label="费用"
          icon={Coins}
          loading={firstRead}
          unavailable={!summary || pendingOnly || !hasCompleteCost(summary)}
          value={costText(summary)}
          meta={
            summary && !pendingOnly && !hasCompleteCost(summary) ? '费用未完整计价' : metricMeta
          }
        />
        <MetricCard
          label="调用次数"
          icon={Activity}
          tone="primary"
          loading={firstRead}
          unavailable={!summary || pendingOnly}
          value={summary?.requestCount.toLocaleString()}
          unit="次"
          meta={metricMeta}
        />
        <MetricCard
          label={scoped ? '企业状态' : '企业'}
          icon={Building2}
          loading={tenants.isLoading}
          unavailable={!tenantsReadable || (scoped && !selectedTenant)}
          value={
            scoped
              ? selectedTenant?.status === 'active'
                ? '正常'
                : '已冻结'
              : (tenants.data?.length ?? 0).toLocaleString()
          }
          unit={scoped ? undefined : '家'}
          meta={
            !tenantsReadable
              ? '企业列表暂不可用'
              : scoped
                ? (selectedTenant?.name ?? '企业不在列表中')
                : `正常 ${active} · 已冻结 ${suspended}`
          }
        />
      </MetricGrid>
      {usage.error ? (
        <PagePanel>
          <ContentState
            tone={denied ? 'warning' : 'error'}
            title={denied ? '无权查看企业用量' : '企业用量读取失败'}
            description={usage.error.message || undefined}
            actions={
              !denied && (
                <Button loading={usage.isFetching} onClick={() => void usage.refetch()}>
                  重试
                </Button>
              )
            }
          />
        </PagePanel>
      ) : !data ? (
        <PagePanel>
          <div role="status" aria-label="正在读取企业用量">
            <Skeleton active paragraph={{ rows: 6 }} />
          </div>
        </PagePanel>
      ) : (
        <>
          {data.meta?.hasMissingEvents && (
            <StatusNotice
              as="p"
              tone="warning"
              role="status"
              className="platform-tenant-usage-feedback"
            >
              {scoped ? '该企业部分用量尚未归集。' : '部分用量尚未归集。'}
            </StatusNotice>
          )}
          <PagePanel
            title="用量趋势"
            description="按日统计 · UTC+8"
            className="platform-tenant-usage-trend"
          >
            <InlineTabs
              aria-label="趋势指标"
              activeKey={metric}
              onChange={(key) => setMetric(key as AnalysisTrendMetric)}
              items={[
                { key: 'tokens', label: 'Token' },
                { key: 'cost', label: '费用' },
                { key: 'requests', label: '调用次数' }
              ]}
            />
            {pendingOnly ? (
              <ContentState busy title={`${scopeLabel}本月用量尚未归集`} />
            ) : missingTokens ? (
              <ContentState
                title="Token 计量不完整"
                description="部分请求缺少 Token 计量，暂不绘制趋势。"
              />
            ) : missingCost ? (
              <ContentState
                title="费用未完整计价"
                description="部分请求缺少价格或汇率，暂不绘制趋势。"
              />
            ) : charts?.length && summary?.requestCount ? (
              <HomeUsageTrend data={charts} metric={metric} interval="day" />
            ) : (
              <ContentState
                title={points ? `${scopeLabel}${month} 暂无调用` : '用量趋势暂不可用'}
                description={points ? '切换月份或企业后查看。' : undefined}
              />
            )}
          </PagePanel>
          <div className="platform-tenant-usage-grid">
            <PagePanel title="企业用量" flush>
              <DataTable<UsageBreakdown>
                rowKey="id"
                pagination={false}
                tableLayout="auto"
                scroll={{ x: 'max-content' }}
                dataSource={data.byTenant ?? []}
                locale={{
                  emptyText: data.byTenant
                    ? scoped
                      ? '该企业本月暂无用量'
                      : '暂无企业用量'
                    : '企业用量暂不可用'
                }}
                columns={[
                  {
                    title: '企业',
                    dataIndex: 'label',
                    render: (label: string, row) => (
                      <Link className="platform-tenant-usage-link" to={tenantHref(row.id)}>
                        {label || row.id}
                      </Link>
                    )
                  },
                  { title: 'Token', align: 'right', render: (_, row) => tokenText(row) },
                  { title: '费用', align: 'right', render: (_, row) => costText(row) },
                  {
                    title: '调用次数',
                    align: 'right',
                    render: (_, row) => row.requestCount.toLocaleString()
                  }
                ]}
              />
            </PagePanel>
            <PagePanel title="模型用量">
              {data.byModel?.length ? (
                <ul className="platform-tenant-usage-models">
                  {data.byModel.map((row) => (
                    <li key={row.id}>
                      <span>{row.label}</span>
                      <strong>{tokenText(row)}</strong>
                      <small>{costText(row)}</small>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="platform-tenant-usage-empty">
                  {data.byModel
                    ? scoped
                      ? '该企业本月暂无模型用量'
                      : '暂无模型用量'
                    : '模型用量暂不可用'}
                </p>
              )}
            </PagePanel>
          </div>
        </>
      )}
    </div>
  );
}
