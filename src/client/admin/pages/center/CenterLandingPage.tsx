import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Building2, ChevronRight, Plus } from 'lucide-react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  ContentState,
  Form,
  Input,
  Modal,
  Select,
  Skeleton,
  Tag
} from '@keeco/components/basic';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { PageActionsSlot, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import { useCreateTenant, usePlatformUsage, useTenants } from '@keeco/shared/hooks';
import type { TenantDTO } from '@keeco/shared/api';
import { buildCenterNavigation } from '../../navigation';
import { rebaseAdminHref, withRouteQuery } from '../../routing';
import ManagementAccessEmptyPage from '../ManagementAccessEmptyPage';
import { AnalysisRangeToolbar } from '../shared/analysis/AnalysisRangeToolbar';
import {
  HomeGrid,
  HomeLink,
  HomeRangeRow,
  HomeRankingPanel,
  HomeRequestsMetric,
  HomeStaleNotice,
  HomeTokensMetric,
  HomeTrendPanel,
  HomeUsageFeedback,
  homeUsageFigures
} from '../shared/analysis/ConsoleHomeAnalysis';
import { rankBreakdown } from '../shared/analysis/analysisMetrics';
import { toUsageQueryParams, type AnalysisRangeValue } from '../shared/analysis/analysisTimeRange';
import { useHomeRange } from '../shared/analysis/useHomeRange';
import { TenantRecordDetails } from './TenantRecordDetails';
import { TenantDraftGuard } from './TenantDraftGuard';
import { PlatformHomeStatus } from './PlatformHomeStatus';
import './CenterLandingPage.css';

const FILTER_KEY = 'keeco.platform-home.filters';
const SCROLL_KEY = 'keeco.platform-home.scroll';
const RANGE_KEY = 'keeco.platform-home.range';
const PREVIEW_LIMIT = 8;

type StatusFilter = 'all' | TenantDTO['status'];

interface StoredFilters {
  keyword: string;
  status: StatusFilter;
}

export default function CenterLandingPage() {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const detailId = searchParams.get('detail');
  const detailTrigger = useRef<HTMLAnchorElement | null>(null);
  const roles = user?.roles ?? [];
  const canManageTenants = hasPermission(roles, 'tenant.manage');
  const accessible = buildCenterNavigation().filter(
    (item) =>
      !item.requiredAnyPermissions ||
      item.requiredAnyPermissions.some((perm) => hasPermission(roles, perm))
  );
  const tenantsQuery = useTenants({ enabled: canManageTenants });
  const { range, selectRange } = useHomeRange(`${RANGE_KEY}:${user?.accountId || ''}`);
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
  const createTenant = useCreateTenant();
  const submittingTenant = useRef(false);
  const filterKey = `${FILTER_KEY}:${user?.accountId || ''}`;
  const scrollKey = `${SCROLL_KEY}:${user?.accountId || ''}`;
  const [filters, setFilters] = useState<StoredFilters>(() => readFilters(filterKey));
  const [loadedFilterKey, setLoadedFilterKey] = useState(filterKey);
  if (loadedFilterKey !== filterKey) {
    setLoadedFilterKey(filterKey);
    setFilters(readFilters(filterKey));
  }
  const [createOpen, setCreateOpen] = useState(false);
  const [createDirty, setCreateDirty] = useState(false);
  const [closingDraft, setClosingDraft] = useState(false);
  const [createError, setCreateError] = useState('');
  const [createForm] = Form.useForm<{ name: string }>();
  const rootRef = useRef<HTMLDivElement>(null);
  const accessDenied = tenantsQuery.error?.status === 403 || tenantsQuery.error?.status === 401;
  const listReady = canManageTenants && !accessDenied && tenantsQuery.data != null;
  const href = (to: string) => rebaseAdminHref(to, location.pathname);

  useLayoutEffect(() => {
    if (!detailId && detailTrigger.current) {
      const target = detailTrigger.current.isConnected
        ? detailTrigger.current
        : rootRef.current?.querySelector<HTMLInputElement>('.platform-home-search input');
      target?.focus({ preventScroll: true });
      detailTrigger.current = null;
    }
  }, [detailId]);

  function closeDetail() {
    if (location.state?.platformHomeDetail === detailId) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.delete('detail');
    setSearchParams(next, { replace: true });
  }

  useEffect(() => {
    try {
      sessionStorage.setItem(filterKey, JSON.stringify(filters));
    } catch {
      /* Optional UI persistence. */
    }
  }, [filters, filterKey]);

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

  const tenants = useMemo(() => {
    const rows = [...(tenantsQuery.data ?? [])].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt)
    );
    const keyword = filters.keyword.trim().toLowerCase();
    return rows.filter((tenant) => {
      if (filters.status !== 'all' && tenant.status !== filters.status) return false;
      return !keyword || tenant.name.toLowerCase().includes(keyword);
    });
  }, [filters.keyword, filters.status, tenantsQuery.data]);
  const filtered = filters.keyword.trim() !== '' || filters.status !== 'all';
  const matchingQuery = new URLSearchParams();
  if (filters.keyword.trim()) matchingQuery.set('q', filters.keyword.trim());
  if (filters.status !== 'all') matchingQuery.set('status', filters.status);
  const directoryHref = href(
    '/center/workspaces' + (matchingQuery.size ? '?' + matchingQuery.toString() : '')
  );
  const preview = tenants.slice(0, filtered ? 20 : PREVIEW_LIMIT);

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

  async function submitCreate() {
    if (submittingTenant.current) return;
    submittingTenant.current = true;
    try {
      const values = await createForm.validateFields();
      setCreateError('');
      const created = await createTenant.mutateAsync({ name: values.name.trim() });
      setFilters({ keyword: created.name, status: 'all' });
      setCreateOpen(false);
      createForm.resetFields();
    } catch (error) {
      if (error && typeof error === 'object' && 'errorFields' in error) return;
      setCreateError(error instanceof Error && error.message ? error.message : '创建失败');
    } finally {
      submittingTenant.current = false;
    }
  }

  const totalTenants = tenantsQuery.data?.length ?? 0;
  const activeTenants =
    tenantsQuery.data?.filter((tenant) => tenant.status === 'active').length ?? 0;
  const openCreate = () => {
    setCreateError('');
    setCreateDirty(false);
    setClosingDraft(false);
    setCreateOpen(true);
  };

  return (
    <ProPageContainer surface="admin">
      <div ref={rootRef} className="console-home">
        <PageHeader
          title="平台总览"
          description="管理入驻企业，查看平台调用与节点运行状态。"
          primaryAction={
            <Button
              type="primary"
              icon={<Plus size={16} aria-hidden />}
              disabled={createTenant.isPending}
              onClick={openCreate}
            >
              创建企业
            </Button>
          }
        />
        <HomeRangeRow>
          <AnalysisRangeToolbar range={range} billing={false} onRangeChange={selectRange} />
        </HomeRangeRow>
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
            unavailable={!tenantsQuery.data}
            value={totalTenants.toLocaleString()}
            unit="家"
            meta={
              tenantsQuery.data
                ? `正常 ${activeTenants} · 已停用 ${totalTenants - activeTenants}`
                : accessDenied
                  ? '无权查看企业列表'
                  : '企业列表暂不可用'
            }
            to={workspaces ? href(workspaces.to) : undefined}
          />
          <HomeTokensMetric figures={figures} to={usageHref({ metric: 'tokens' })} />
          <HomeRequestsMetric figures={figures} to={usageHref({ metric: 'requests' })} />
          <PlatformHomeStatus />
        </MetricGrid>

        <HomeGrid>
          <HomeTrendPanel
            figures={figures}
            metrics={platformTrendMetrics}
            link={(metric) => usageHref({ metric })}
            emptyDescription="企业成员通过智能体或 API 调用模型后，这里会显示全平台的用量趋势。"
          />
          <HomeRankingPanel
            figures={figures}
            title="企业调用排行"
            link={{ to: usageHref({ metric: 'requests', group: 'byTenant' }), label: '查看全部' }}
            items={rankBreakdown(usage?.byTenant, 'requests', 5)}
            available={Boolean(usage?.byTenant)}
            empty="所选日期内暂无企业调用"
          />
        </HomeGrid>

        <HomeGrid>
          <PagePanel
            title="企业"
            flush
            className="platform-home-tenants"
            aria-busy={tenantsQuery.isLoading}
            extra={workspaces && <HomeLink to={directoryHref}>全部企业</HomeLink>}
          >
            <div className="platform-home-filters">
              <UnifiedSearchInput
                allowClear
                className="platform-home-search"
                aria-label="搜索企业名称"
                placeholder="搜索企业名称"
                value={filters.keyword}
                onChange={(keyword) => setFilters((current) => ({ ...current, keyword }))}
              />
              <Select
                className="platform-home-status"
                aria-label="企业状态"
                value={filters.status}
                options={[
                  { value: 'all', label: '全部状态' },
                  { value: 'active', label: '正常' },
                  { value: 'suspended', label: '已停用' }
                ]}
                onChange={(status: StatusFilter) =>
                  setFilters((current) => ({ ...current, status }))
                }
              />
              {filtered && (
                <Button type="text" onClick={() => setFilters({ keyword: '', status: 'all' })}>
                  清除筛选
                </Button>
              )}
              <PageActionsSlot />
            </div>
            {tenantsQuery.isLoading ? (
              <div role="status" aria-label="正在加载企业" className="platform-home-loading">
                <Skeleton active title={false} paragraph={{ rows: 4 }} />
              </div>
            ) : accessDenied ? (
              <ContentState
                tone="warning"
                title="无权读取企业列表"
                description="企业列表需要企业管理权限，权限变更后可重新读取。"
                actions={<Button onClick={() => void tenantsQuery.refetch()}>重试</Button>}
              />
            ) : tenantsQuery.error && !tenantsQuery.data ? (
              <ContentState
                tone="error"
                title="企业列表加载失败"
                description={tenantsQuery.error.message || undefined}
                actions={<Button onClick={() => void tenantsQuery.refetch()}>重试</Button>}
              />
            ) : preview.length === 0 ? (
              <ContentState
                icon={<Building2 size={32} aria-hidden />}
                title={filtered ? '没有匹配的企业' : '还没有企业'}
                description={
                  filtered
                    ? '调整搜索词或状态后再试。'
                    : '创建第一家企业后，即可为其分配成员与模型。'
                }
                actions={
                  filtered ? (
                    <Button onClick={() => setFilters({ keyword: '', status: 'all' })}>
                      清除筛选
                    </Button>
                  ) : (
                    <Button type="primary" onClick={openCreate}>
                      创建企业
                    </Button>
                  )
                }
              />
            ) : (
              <div className="platform-home-table">
                <div className="platform-home-row platform-home-row-head">
                  <span>企业名称</span>
                  <span>状态</span>
                  <span>成员</span>
                  <span>创建日期</span>
                  <span />
                </div>
                {preview.map((tenant) => (
                  <Link
                    key={tenant.id}
                    className="platform-home-row"
                    to={withRouteQuery(location.pathname + location.search, { detail: tenant.id })}
                    state={{ platformHomeDetail: tenant.id }}
                    onClick={(event) => {
                      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                        detailTrigger.current = event.currentTarget;
                      }
                    }}
                  >
                    <span className="platform-home-name">
                      <span className="platform-home-avatar" aria-hidden>
                        {tenant.name.slice(0, 1)}
                      </span>
                      <span>{tenant.name}</span>
                    </span>
                    <span>
                      <Tag
                        color={tenant.status === 'active' ? 'success' : 'default'}
                        bordered={false}
                      >
                        {tenant.status === 'active' ? '正常' : '已停用'}
                      </Tag>
                    </span>
                    <span title={tenant.memberCount == null ? '成员数量暂不可用' : undefined}>
                      <span className="platform-home-field-label">成员 </span>
                      {tenant.memberCount ?? '—'}
                    </span>
                    <span>
                      <span className="platform-home-field-label">创建于 </span>
                      {formatCreatedAt(tenant.createdAt)}
                    </span>
                    <ChevronRight size={16} aria-hidden />
                  </Link>
                ))}
              </div>
            )}
            {tenantsQuery.error && tenantsQuery.data && (
              <StatusNotice as="div" tone="error" className="platform-home-state" role="alert">
                刷新失败，当前显示上次结果。
                <Button type="link" onClick={() => void tenantsQuery.refetch()}>
                  重试
                </Button>
              </StatusNotice>
            )}
            {tenants.length > preview.length && (
              <Link className="platform-home-more" to={directoryHref}>
                {filtered ? '查看全部匹配企业' : '查看全部企业'}（{tenants.length}）
              </Link>
            )}
          </PagePanel>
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
        </HomeGrid>
      </div>

      {detailId && <TenantRecordDetails key={detailId} id={detailId} onClose={closeDetail} />}
      <Modal
        title="创建企业"
        open={createOpen}
        destroyOnHidden
        overlaySize="standard"
        okText="创建企业"
        cancelText="取消"
        confirmLoading={createTenant.isPending}
        onCancel={() => {
          if (createTenant.isPending) return;
          if (createDirty) setClosingDraft(true);
          else setCreateOpen(false);
        }}
        onOk={() => void submitCreate()}
      >
        <Form
          form={createForm}
          layout="vertical"
          clearOnDestroy
          onValuesChange={(_, values) => setCreateDirty(Boolean(values.name))}
        >
          <Form.Item
            label="企业名称"
            name="name"
            rules={[{ required: true, whitespace: true, message: '请输入企业名称' }]}
          >
            <Input maxLength={80} showCount />
          </Form.Item>
        </Form>
        {createError && (
          <StatusNotice as="p" tone="error" role="alert">
            {createError}
          </StatusNotice>
        )}
      </Modal>
      {createOpen && createDirty && (
        <TenantDraftGuard
          closing={closingDraft}
          saving={createTenant.isPending}
          onStay={() => setClosingDraft(false)}
          onDiscard={() => setCreateOpen(false)}
        />
      )}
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

function readFilters(key: string): StoredFilters {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return { keyword: '', status: 'all' };
    const parsed = JSON.parse(raw) as Partial<StoredFilters>;
    const status =
      parsed.status === 'active' || parsed.status === 'suspended' ? parsed.status : 'all';
    return { keyword: typeof parsed.keyword === 'string' ? parsed.keyword : '', status };
  } catch {
    return { keyword: '', status: 'all' };
  }
}

function formatCreatedAt(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  if (match) return match[1];
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString().slice(0, 10);
}
