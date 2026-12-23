import { useState } from 'react';
import dayjs from 'dayjs';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  ContentState,
  DatePicker,
  Disclosure,
  Select,
  Skeleton
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { DataTable } from '@keeco/components';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { usePlatformUsage, useTenants } from '@keeco/shared/hooks';
import type { UsageBreakdown, UsageTotals } from '@keeco/shared/api';
import { formatTokens, formatYuan } from '@keeco/shared/domain';
import { rebaseAdminHref, withRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import { formatDuration } from '../ops/services/service-metric';
import { EnterpriseUsageTrend } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/EnterpriseUsageTrend';
import { type AnalysisTrendMetric } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisMetrics';
import { PLATFORM_TENANT_ANALYSIS_SECTIONS } from '@keeco/plugins/libraries/console/client/pages/shared/UsageInsightHelpers';
import { PlatformUsageDetail, UsageMetricTabs, usageRangeCaption } from './PlatformUsageDetail';
import './TenantUsageAnalysis.css';

const MONTH = 'usage_month';
const TENANT = 'usage_tenant';

function hasCompleteCost(value: UsageTotals) {
  return Boolean(
    !value.unpricedRequestCount &&
    !value.unconvertedRequestCount &&
    (!value.pricingStatus || value.pricingStatus === 'complete') &&
    value.cost != null &&
    String(value.cost).trim() &&
    Number.isFinite(Number(value.cost))
  );
}
function tokenText(value: UsageTotals) {
  return value.missingUsageRequestCount ? 'Token 计量不完整' : formatTokens(value.totalTokens);
}
function costText(value: UsageTotals) {
  return hasCompleteCost(value) ? formatYuan(Number(value.cost)) : '费用未完整计价';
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
  const navigate = useNavigate();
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
  const clearFilters = () => {
    const next = new URLSearchParams(params);
    next.delete(MONTH);
    next.delete(TENANT);
    setParams(next, { replace: true });
  };
  const denied = usage.error?.status === 401 || usage.error?.status === 403;
  const data = denied ? undefined : usage.data;
  // A delivery failure also leaves usage incomplete, even when the server's
  // hasMissingEvents only reacts to pending deliveries.
  const failedDeliveries = data?.meta?.failedDeliveryEvents ?? 0;
  const incomplete = Boolean(data?.meta?.hasMissingEvents) || failedDeliveries > 0;
  const tenantsReadable =
    tenants.data && tenants.error?.status !== 401 && tenants.error?.status !== 403;
  const options = tenantsReadable ? tenants.data : [];
  const selectedTenant = options?.find((t) => t.id === tenantId);
  const tenantHref = (id: string) => withRouteQuery(pathname + search, { detail: id });
  const onChange = (next: AnalysisTrendMetric) => {
    if (next === 'tokens') return;
    navigate(
      rebaseAdminHref(
        withRouteQuery('/center/usage', {
          metric: next,
          period: 'month',
          date: month + '-01',
          usage_tenant: tenantId
        }),
        pathname
      )
    );
  };
  const rows = [...(data?.byTenant ?? [])].sort((a, b) => b.totalTokens - a.totalTokens);
  const detailId = tenantId || rows[0]?.id;
  const summary = data?.totals;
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
  const thisMonth = month === currentMonth();
  return (
    <div className="platform-tenant-usage keeco-toolbar-options">
      {tenants.error && (
        <StatusNotice tone="error">
          企业列表读取失败，企业筛选和状态暂不可用。
          <Button type="link" onClick={() => void tenants.refetch()}>
            重试
          </Button>
        </StatusNotice>
      )}
      {incomplete && (
        <StatusNotice tone="warning">
          {tenantId ? '该企业部分用量尚未归集。' : '部分用量尚未归集。'}
          {failedDeliveries > 0 && `投递失败 ${failedDeliveries} 次。`}
          {(data?.meta?.sourceLagSeconds ?? 0) > 0 &&
            `数据滞后 ${formatDuration(data?.meta?.sourceLagSeconds)}。`}
        </StatusNotice>
      )}
      <PlatformUsageDetail
        metric="tokens"
        onChange={onChange}
        title={thisMonth ? '本月企业用量' : '企业用量分析'}
        range={usageRangeCaption(data, month) + ' · 上海时间'}
        controls={
          <>
            <DatePicker
              picker="month"
              className="platform-tenant-usage-month"
              aria-label="统计月份"
              inputReadOnly
              allowClear={false}
              format="YYYY 年 M 月"
              variant="borderless"
              value={dayjs(month + '-01')}
              maxDate={dayjs(currentMonth() + '-01')}
              onChange={(value) => {
                const next = value?.format('YYYY-MM') || '';
                update(MONTH, next === currentMonth() ? '' : next);
              }}
            />
            {(tenantId || !thisMonth) && (
              <Button type="text" onClick={clearFilters}>
                清除筛选
              </Button>
            )}
          </>
        }
        facts={[
          [
            '企业范围',
            <Select
              aria-label="企业范围"
              className="platform-tenant-usage-tenant"
              showSearch
              optionFilterProp="label"
              variant="borderless"
              disabled={!tenantsReadable}
              value={tenantId}
              options={[
                { value: '', label: '全部企业' },
                ...(tenantId && !selectedTenant ? [{ value: tenantId, label: '所选企业' }] : []),
                ...(options ?? []).map((tenant) => ({ value: tenant.id, label: tenant.name }))
              ]}
              onChange={(value: string) => update(TENANT, value)}
            />
          ],
          ['请求总数', summary && !pendingOnly ? summary.requestCount.toLocaleString() : '—'],
          ['Token 合计', summary && !pendingOnly ? tokenText(summary) : '—'],
          ['费用合计', summary && !pendingOnly ? costText(summary) : '—'],
          ...(selectedTenant
            ? [
                ['企业状态', selectedTenant.status === 'active' ? '正常' : '已冻结'] as [
                  string,
                  string
                ]
              ]
            : [])
        ]}
        footer={
          <>
            <Button color="primary" variant="filled" onClick={onBack}>
              返回列表
            </Button>
            {detailId && !denied && (
              <ManagementRouteButton type="primary" to={tenantHref(detailId)}>
                查看企业
              </ManagementRouteButton>
            )}
          </>
        }
      >
        {usage.error ? (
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
        ) : !data ? (
          <div role="status" aria-label="正在读取企业用量">
            <Skeleton active paragraph={{ rows: 6 }} />
          </div>
        ) : pendingOnly ? (
          <ContentState busy title="本月用量尚未归集" />
        ) : (
          <DataTable<UsageBreakdown>
            rowKey="id"
            zebra={false}
            sticky={false}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            scroll={{ x: 480 }}
            dataSource={rows}
            locale={{
              emptyText: data.byTenant
                ? tenantId
                  ? '该企业本月暂无用量'
                  : '暂无企业用量'
                : '企业用量暂不可用'
            }}
            columns={[
              {
                title: '企业',
                dataIndex: 'label',
                render: (label: string, row) => (
                  <Link className="platform-usage-link" to={tenantHref(row.id)}>
                    {label || row.id}
                  </Link>
                )
              },
              { title: 'Token', render: (_, row) => tokenText(row) },
              { title: '请求数', render: (_, row) => row.requestCount.toLocaleString() },
              { title: thisMonth ? '本月费用' : '费用', render: (_, row) => costText(row) }
            ]}
          />
        )}
      </PlatformUsageDetail>
      {data && !pendingOnly && (
        <Disclosure className="platform-tenant-usage-more">
          <Disclosure.Summary>用量趋势与模型用量</Disclosure.Summary>
          <PagePanel
            title="用量趋势"
            description="按日统计 · UTC+8"
            extra={
              !tenantId && options?.length ? (
                <span>
                  共 {options.length} 家企业 · 正常{' '}
                  {options.filter((t) => t.status === 'active').length} · 已冻结{' '}
                  {options.filter((t) => t.status === 'suspended').length}
                </span>
              ) : undefined
            }
          >
            <UsageMetricTabs id="platform-tenant-trend" metric={metric} onChange={setMetric} />
            <div
              id="platform-tenant-trend-panel"
              role="tabpanel"
              aria-labelledby={`platform-tenant-trend-metric-${metric}-tab`}
            >
              {missingTokens ? (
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
                <EnterpriseUsageTrend data={charts} metric={metric} label="用量趋势" />
              ) : (
                <ContentState title={points ? month + ' 暂无调用' : '用量趋势暂不可用'} />
              )}
            </div>
          </PagePanel>
          <PagePanel title="模型用量" flush>
            <DataTable<UsageBreakdown>
              rowKey="id"
              zebra={false}
              sticky={false}
              pagination={{ pageSize: 20, hideOnSinglePage: true }}
              dataSource={data.byModel ?? []}
              locale={{ emptyText: data.byModel ? '暂无模型用量' : '模型用量暂不可用' }}
              columns={[
                { title: '模型', dataIndex: 'label' },
                { title: 'Token', render: (_, row) => tokenText(row) },
                { title: '费用', render: (_, row) => costText(row) }
              ]}
            />
          </PagePanel>
        </Disclosure>
      )}
    </div>
  );
}
