import { useContext, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { Button, ContentState } from '@keeco/components/basic';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useTenantUsage, useUsersTable } from '@keeco/shared/hooks';
import { useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { AnalysisRangeToolbar } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/AnalysisRangeToolbar';
import { TenantHomeAnalysis } from './TenantHomeAnalysis';
import { HomeStaleNotice } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/ConsoleHomeAnalysis';
import {
  billingPeriodRange,
  toUsageQueryParams
} from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisTimeRange';
import { useHomeRange } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/useHomeRange';

const title = '企业总览';
const description = '查看本企业的模型调用、Token 与成本概况。';

export default function OverviewPage() {
  const { tid: routeTenantId } = useAdminRouteQuery();
  const { user } = useAuth();
  const tenantId = routeTenantId || user?.tenantId;
  const storageKey = `keeco.console-home.range:${user?.accountId || ''}:${tenantId || 'current'}`;
  const toolbar = useContext(ManagementToolbarContext);
  const { range, billingActive, selectRange, selectBilling } = useHomeRange(storageKey, 'month');
  const usageParams = useMemo(
    () => toUsageQueryParams(range, billingActive ? 'billing' : undefined),
    [billingActive, range]
  );
  const usageQuery = useTenantUsage({
    ...usageParams,
    sections: 'totals,trend_basic,by_user,by_agent'
  });
  // Isolate the model ranking so a failed aggregation can be retried without dropping the totals.
  const modelQuery = useTenantUsage({ ...usageParams, sections: 'by_model' });
  const membersQuery = useUsersTable(
    { page: 1, pageSize: 1 },
    { enabled: hasPermission(user?.roles ?? [], 'workspace.access') }
  );

  const usage = usageQuery.data && {
    ...usageQuery.data,
    byModel:
      modelQuery.error?.status === 401 || modelQuery.error?.status === 403
        ? undefined
        : modelQuery.data?.byModel
  };
  const retryUsage = () => void usageQuery.refetch();
  if (usageQuery.error?.status === 403 || usageQuery.error?.status === 401) {
    return (
      <ProPageContainer surface="admin">
        <div className="console-home">
          <PageHeader title={title} description={description} />
          <PagePanel>
            <ContentState
              tone="warning"
              title="无权查看当前企业的用量"
              description="请联系企业管理员开通用量查看权限，或切换到已授权的企业。"
              actions={
                <>
                  {toolbar && (
                    <Button loading={toolbar.busy} onClick={toolbar.chooseScope}>
                      选择其他企业
                    </Button>
                  )}
                  <Link to="/">返回工作区</Link>
                </>
              }
            />
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  }

  const displayedRange = (billingActive && billingPeriodRange(usage?.billingPeriod)) || range;
  return (
    <ProPageContainer surface="admin">
      <div className="console-home">
        <PageHeader title={title} description={description} />
        {usageQuery.error && usage && (
          <HomeStaleNotice
            updatedAt={usageQuery.dataUpdatedAt}
            fetching={usageQuery.isFetching}
            onRetry={retryUsage}
          />
        )}
        <TenantHomeAnalysis
          rangeToolbar={
            <AnalysisRangeToolbar
              range={displayedRange}
              billingActive={billingActive}
              billingPeriod={usage?.billingPeriod}
              onBillingSelect={selectBilling}
              onRangeChange={selectRange}
            />
          }
          range={displayedRange}
          period={billingActive ? 'billing' : undefined}
          loading={!usage && (usageQuery.isLoading || usageQuery.isFetching)}
          failed={Boolean(usageQuery.error && !usage)}
          onRetry={retryUsage}
          usage={usage}
          memberCount={membersQuery.error ? undefined : membersQuery.data?.pagination?.total}
          modelStatus={{
            loading: modelQuery.isFetching,
            error: Boolean(modelQuery.error),
            retry: () => void modelQuery.refetch()
          }}
        />
      </div>
    </ProPageContainer>
  );
}
