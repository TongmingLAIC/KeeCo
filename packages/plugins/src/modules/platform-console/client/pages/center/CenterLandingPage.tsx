import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { Building2 } from 'lucide-react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, ContentState, Skeleton, Table, Tag } from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import { usePlatformUsage, useTenants } from '@keeco/shared/hooks';

import { buildCenterNavigation } from '../../navigation';
import { rebaseAdminHref, withRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import ManagementAccessEmptyPage from '@keeco/plugins/console-ui/client/pages/ManagementAccessEmptyPage';
import { AnalysisRangeToolbar } from '@keeco/plugins/console-ui/client/pages/shared/analysis/AnalysisRangeToolbar';
import {
  HomeLink,
  HomeRankingPanel,
  HomeRequestsMetric,
  HomeStaleNotice,
  HomeTrendPanel,
  HomeUsageFeedback,
  homeUsageFigures
} from '@keeco/plugins/console-ui/client/pages/shared/analysis/ConsoleHomeAnalysis';
import { rankBreakdown } from '@keeco/plugins/console-ui/client/pages/shared/analysis/analysisMetrics';
import {
  toUsageQueryParams,
  type AnalysisRangeValue
} from '@keeco/plugins/console-ui/client/pages/shared/analysis/analysisTimeRange';
import { useHomeRange } from '@keeco/plugins/console-ui/client/pages/shared/analysis/useHomeRange';
import { PlatformHomeStatus } from './PlatformHomeStatus';
import './CenterLandingPage.css';

const SCROLL_KEY = 'keeco.platform-home.scroll';
const RANGE_KEY = 'keeco.platform-home.range';
export default function CenterLandingPage() {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const detailId = searchParams.get('detail');

  const roles = user?.roles ?? [];
  const canManageTenants = hasPermission(roles, 'tenant.manage');
  const accessible = buildCenterNavigation().filter(
    (item) =>
      !item.requiredAnyPermissions ||
      item.requiredAnyPermissions.some((perm) => hasPermission(roles, perm))
  );
  const tenantsQuery = useTenants({ enabled: canManageTenants });
  const { range, selectRange } = useHomeRange(`${RANGE_KEY}:${user?.accountId || ''}`, 'month');
  const usageParams = useMemo(() => toUsageQueryParams(range), [range]);
  const usageQuery = usePlatformUsage(
    { ...usageParams, sections: 'totals,trend_basic,by_tenant' },
    { enabled: canManageTenants }
  );
  // Isolate the model ranking so a failed aggregation can be retried without dropping the totals.
  const modelQuery = usePlatformUsage(
    { ...usageParams, sections: 'by_model' },
    { enabled: canManageTenants }
  );
  const scrollKey = `${SCROLL_KEY}:${user?.accountId || ''}`;
  const rootRef = useRef<HTMLDivElement>(null);
  const accessDenied = tenantsQuery.error?.status === 403 || tenantsQuery.error?.status === 401;
  const listReady = canManageTenants && !accessDenied && tenantsQuery.data != null;
  const href = (to: string) => rebaseAdminHref(to, location.pathname);

  useLayoutEffect(() => {
    if (!listReady) return;
    const scroller = rootRef.current?.closest('.console-page-scroll');
    if (!(scroller instanceof HTMLElement)) return;
    let saved = 0;
    try {
      saved = Number(sessionStorage.getItem(scrollKey));
    } catch {
      /* Optional UI persistence. */
    }
    scroller.scrollTop = Number.isFinite(saved) ? Math.max(0, saved) : 0;
    const rememberPosition = () => {
      try {
        sessionStorage.setItem(scrollKey, String(scroller.scrollTop));
      } catch {
        /* Optional UI persistence. */
      }
    };
    scroller.addEventListener('scroll', rememberPosition, { passive: true });
    return () => scroller.removeEventListener('scroll', rememberPosition);
  }, [scrollKey, listReady]);

  if (!canManageTenants) {
    const entry = accessible.find((item) => item.to !== '/center');
    return entry ? <Navigate to={href(entry.to)} replace /> : <ManagementAccessEmptyPage />;
  }

  const workspaces = accessible.find((item) => item.key === 'tenants');
  const usagePage = accessible.find((item) => item.key === 'usage');
  const denied = (status?: number) => status === 401 || status === 403;
  const usageDenied = denied(usageQuery.error?.status);
  const usageHref = (values: Record<string, string>) =>
    usagePage && !usageDenied
      ? withRouteQuery(href(usagePage.to), { ...platformUsagePeriod(range), ...values })
      : undefined;
  const usage =
    usageDenied || !usageQuery.data
      ? undefined
      : {
          ...usageQuery.data,
          byModel: denied(modelQuery.error?.status) ? undefined : modelQuery.data?.byModel
        };
  const retryUsage = () => void usageQuery.refetch();
  // 平台用量分析 reports cost per original currency, so the home shows no single settled amount.
  const figures = homeUsageFigures({
    usage,
    range,
    loading: !usage && (usageQuery.isLoading || usageQuery.isFetching),
    failed: Boolean(usageQuery.error && !usage && !usageDenied),
    denied: usageDenied,
    onRetry: retryUsage,
    cost: false
  });

  const directory = href(workspaces?.to ?? '/center/workspaces');
  if (detailId) return <Navigate replace to={withRouteQuery(directory, { detail: detailId })} />;
  const tenants = accessDenied ? undefined : tenantsQuery.data;
  const byId = new Map(tenants?.map((tenant) => [tenant.id, tenant]));
  const activeTenants = tenants?.filter((tenant) => tenant.status === 'active').length ?? 0;
  const ranked = [...(usage?.byTenant ?? [])].sort((a, b) => b.requestCount - a.requestCount);
  const openCreate = () => navigate(withRouteQuery(directory, { create: '1' }));
  return (
    <ProPageContainer surface="admin">
      <div ref={rootRef} className="console-home">
        {usageQuery.error && usage && (
          <HomeStaleNotice
            updatedAt={usageQuery.dataUpdatedAt}
            fetching={usageQuery.isFetching}
            onRetry={retryUsage}
          />
        )}
        <HomeUsageFeedback figures={figures} />
        <MetricGrid label="平台概况">
          <MetricCard
            label="企业"
            icon={Building2}
            loading={tenantsQuery.isLoading}
            unavailable={!tenants}
            value={tenants?.length.toLocaleString()}
            unit="家"
            meta={
              tenants
                ? `${activeTenants} 家正常 ${tenants.length - activeTenants} 家停用`
                : accessDenied
                  ? '无权查看企业列表'
                  : '企业列表暂不可用'
            }
            to={workspaces ? href(workspaces.to) : undefined}
          />
          <HomeRequestsMetric
            figures={figures}
            unit={null}
            to={usageHref({ metric: 'requests', group: 'byTenant' })}
          />
          <PlatformHomeStatus to={href('/center/instances')} />
        </MetricGrid>
        <HomeTrendPanel
          figures={figures}
          metrics={platformTrendMetrics}
          link={(metric) => usageHref({ metric, group: 'byTenant' })}
          enterprise={{
            requestTitle: '平台调用趋势',
            rangeToolbar: (
              <AnalysisRangeToolbar range={range} billing={false} onRangeChange={selectRange} />
            )
          }}
          emptyDescription="企业成员通过智能体或 API 调用模型后，这里会显示全平台的用量趋势。"
        />
        <PagePanel
          flush
          className="platform-dashboard-list platform-tenant-ranking"
          title="企业调用排行"
          extra={
            <Button type="primary" onClick={openCreate}>
              创建企业
            </Button>
          }
        >
          {tenantsQuery.isLoading || figures.firstRead ? (
            <Skeleton active paragraph={{ rows: 3 }} />
          ) : accessDenied || (tenantsQuery.error && !tenants) ? (
            <ContentState
              tone={accessDenied ? 'warning' : 'error'}
              title={accessDenied ? '无权读取企业列表' : '企业列表加载失败'}
              actions={<Button onClick={() => void tenantsQuery.refetch()}>重试</Button>}
            />
          ) : tenants?.length === 0 ? (
            <ContentState
              title="还没有企业"
              description="创建第一家企业后，即可为其分配成员与模型。"
            />
          ) : !ranked.length ? (
            <ContentState
              title={
                figures.rankingState(Boolean(usage?.byTenant), '所选日期内暂无企业调用') ??
                '正在加载企业'
              }
            />
          ) : (
            <Table
              rowKey="id"
              pagination={false}
              dataSource={ranked.slice(0, 3)}
              scroll={{ x: 560 }}
              columns={[
                {
                  title: '企业',
                  width: '31%',
                  render: (_, row) => {
                    const tenant = byId.get(row.id);
                    return tenant ? (
                      <Link to={withRouteQuery(directory, { detail: tenant.id })}>
                        {tenant.name}
                      </Link>
                    ) : (
                      row.label || '未归属企业'
                    );
                  }
                },
                {
                  title: '调用次数',
                  width: '24%',
                  render: (_, row) => row.requestCount.toLocaleString()
                },
                {
                  title: '活跃成员',
                  width: '22%',
                  render: (_, row) =>
                    row.activeUserCount == null ? '—' : `${row.activeUserCount.toLocaleString()} 人`
                },
                {
                  title: '状态',
                  render: (_, row) => {
                    const tenant = byId.get(row.id);
                    return tenant ? (
                      <Tag
                        color={tenant.status === 'active' ? 'success' : 'default'}
                        variant="filled"
                      >
                        {tenant.status === 'active' ? '正常' : '已停用'}
                      </Tag>
                    ) : (
                      '—'
                    );
                  }
                }
              ]}
            />
          )}
          {tenantsQuery.error && tenants && (
            <StatusNotice as="div" tone="error" role="alert">
              刷新失败，当前显示上次结果。
              <Button type="link" onClick={() => void tenantsQuery.refetch()}>
                重试
              </Button>
            </StatusNotice>
          )}
        </PagePanel>
        <div className="platform-home-more">
          <HomeLink to={directory}>全部企业</HomeLink>
          {ranked.length > 3 && (
            <HomeLink to={usageHref({ metric: 'requests', group: 'byTenant' })}>完整排行</HomeLink>
          )}
        </div>
        <HomeRankingPanel
          figures={figures}
          title="模型排行"
          items={rankBreakdown(usage?.byModel, 'requests', 5)}
          available={Boolean(usage?.byModel)}
          empty="所选日期内暂无模型调用"
          refresh={{
            loading: modelQuery.isFetching,
            error: Boolean(modelQuery.error) && !usageDenied,
            retry: () => void modelQuery.refetch()
          }}
        />
      </div>
    </ProPageContainer>
  );
}

const platformTrendMetrics = [
  { key: 'requests' as const, label: '调用次数' },
  { key: 'tokens' as const, label: 'Token' }
];

/** 平台用量分析 shows natural periods: open the smallest one that contains the home range. */
function platformUsagePeriod([start, end]: AnalysisRangeValue): Record<string, string> {
  const period = start.isSame(end, 'day')
    ? 'day'
    : start.isSame(end, 'isoWeek')
      ? 'week'
      : start.isSame(end, 'month')
        ? 'month'
        : 'year';
  return { period, date: start.format('YYYY-MM-DD') };
}
