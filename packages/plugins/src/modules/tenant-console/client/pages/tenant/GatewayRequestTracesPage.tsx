import './TenantListToolbar.css';
import './GatewayRequestTracesPage.css';
import { formatByteCount } from './trace-byte-count';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { gatewayTraceMessage, gatewayTraceReasonLabel } from '@keeco/shared/gatewayTraceFailure';
import {
  ChartCanvas as SharedChartCanvas,
  type EChartsCoreOption
} from '@keeco/components/advanced/ChartCanvas';
import {
  Alert,
  Button,
  Collapse,
  ContentState,
  CopyableText,
  DatePicker,
  Dropdown,
  Flex,
  Grid,
  IconButton,
  Input,
  ListItemButton,
  Select,
  Space,
  Tag,
  Tabs,
  Timeline,
  Tooltip,
  Typography,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import type { ProColumns } from '@keeco/components/advanced/ProControls';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { usageMetricIcons } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisMetrics';
import {
  ManagementRangePreset,
  ManagementShellButton
} from '@keeco/components/advanced/ManagementShellButton';
import type { MobileBack } from '@keeco/components/mobile/MobileTopBar';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import type { Dayjs } from 'dayjs';
import dayjs from 'dayjs';
import {
  Activity,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  OctagonAlert,
  RefreshCw,
  SlidersHorizontal,
  Timer
} from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import {
  type GatewayLLMCaptureSummary,
  type GatewayLLMContextPage,
  type GatewayLLMPayload,
  type GatewayRequestTrace,
  type GatewayRequestTraceQuery,
  type GatewayRequestTraceSpan,
  type GatewayRequestTraceStatistics,
  type GatewayRequestTraceStatusCount,
  type GatewayRequestTraceTrendPoint,
  type GatewayRouteDecision,
  type GatewayRoutingAttempt
} from '@keeco/shared/api';
import {
  CACHE_TOKEN_SERIES,
  buildTraceHighlightGraph,
  formatCacheTokenCaption,
  formatCostByCurrency,
  formatMillisecondsAsSeconds,
  normalizeProtocolRouteProtocol,
  protocolRouteStrategyLabel,
  protocolRouteSummary,
  resolveCacheTokenBuckets
} from '@keeco/shared/domain';
import {
  useGatewayLLMContext,
  useGatewayRequestTrace,
  useGatewayRequestTraceStatistics,
  useGatewayRequestTraces
} from '@keeco/shared/hooks';
import { resolveThemeStyleRoot } from '@keeco/shared/theme';
import { useThemeRevision } from '@keeco/components/basic';
import {
  ProtocolRouteGraphView,
  type ProtocolRouteEdgeVerifyView
} from '@keeco/components/advanced';
import { ProPageContainer } from '@keeco/components/advanced';
import { DataProTable } from '@keeco/components/advanced';
import { useRemoteTableState, type RemoteTableState } from '@keeco/components';
import { modelDetailPath } from './modelDetailNavigation';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { EnterpriseResult } from './EnterpriseResult';
import { EnterpriseAnalysisDrawer } from './EnterpriseAnalysisDrawer';
import { ModelDetailShortcut, ModelInfoPanel } from './ModelInfoPanel';
import { EnterpriseUsageTrend } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/EnterpriseUsageTrend';
import {
  DEFAULT_GATEWAY_TRACE_FILTERS,
  gatewayTraceSearchEquals,
  gatewayTraceSearchParams,
  gatewayTraceStateFromSearch,
  gatewayTraceStatisticsInterval,
  withDefaultGatewayTraceRange,
  traceDetailPath,
  type GatewayTraceQueryForm
} from './gatewayRequestNavigation';

export type { GatewayTraceQueryForm } from './gatewayRequestNavigation';

const { Text } = Typography;

interface SpanTreeNode {
  span: GatewayRequestTraceSpan;
  children: SpanTreeNode[];
}

interface SpanGanttRow {
  span: GatewayRequestTraceSpan;
  depth: number;
  childCount: number;
  offsetMs: number;
  durationMs: number;
  startMs: number;
  endMs: number;
  spanId: string;
  spanKey: string;
}

type TraceTextFilters = Required<
  Pick<GatewayTraceQueryForm, 'keyword' | 'agentId' | 'model' | 'gatewayRevision'>
>;

const EMPTY_TRACE_TEXT: TraceTextFilters = {
  keyword: '',
  agentId: '',
  model: '',
  gatewayRevision: ''
};

function traceTextKey(filters: Partial<TraceTextFilters>) {
  return JSON.stringify([
    filters.keyword?.trim() ?? '',
    filters.agentId?.trim() ?? '',
    filters.model?.trim() ?? '',
    filters.gatewayRevision?.trim() ?? ''
  ]);
}

function traceTextFilters(filters: Partial<TraceTextFilters>): TraceTextFilters {
  return {
    keyword: filters.keyword ?? '',
    agentId: filters.agentId ?? '',
    model: filters.model ?? '',
    gatewayRevision: filters.gatewayRevision ?? ''
  };
}

const traceStatusOptions = [
  { label: '全部状态', value: 'all' },
  { label: '成功', value: 'succeeded' },
  { label: '失败', value: 'failed' }
];

const gatewayInstanceOptions = [
  { label: '全部实例', value: 'all' },
  { label: '网关 A', value: 'gateway-a' },
  { label: '网关 B', value: 'gateway-b' },
  { label: '控制面 API', value: 'api' }
];

const traceRangePresets = [
  { label: '近 24 小时', hours: 24 },
  { label: '近 1 小时', hours: 1 },
  { label: '近 7 天', hours: 7 * 24 },
  { label: '近 30 天', hours: 30 * 24 }
].map(({ label, hours }) => ({
  label,
  hours,
  value: (): [Dayjs, Dayjs] => {
    const end = dayjs();
    return [end.subtract(hours, 'hour'), end];
  }
}));

function tracePresetForRange(from?: string, to?: string) {
  if (!from || !to || Math.abs(dayjs().diff(to, 'minute')) > 1) return;
  const minutes = dayjs(to).diff(from, 'minute');
  return traceRangePresets.find((preset) => preset.hours * 60 === minutes);
}

const TRACE_PAGE_DESCRIPTION = '查看经模型网关发出的每次请求，按筛选条件统计成功率、耗时与用量。';

export function buildGatewayTraceQueryParams(
  filters: GatewayTraceQueryForm,
  tableState: Pick<RemoteTableState, 'page' | 'pageSize'>
): GatewayRequestTraceQuery {
  const search = filters.keyword?.trim() ?? '';
  const agentId = filters.agentId?.trim() ?? '';
  const gatewayRevision = filters.gatewayRevision?.trim() ?? '';
  const base = {
    ...(filters.model?.trim() ? { model: filters.model.trim() } : {}),
    page: tableState.page,
    pageSize: tableState.pageSize,
    status: filters.status === 'all' ? undefined : filters.status,
    callerType: filters.callerType === 'all' ? undefined : filters.callerType || undefined,
    agentId: agentId || undefined,
    gatewayRevision: gatewayRevision || undefined,
    gatewayInstance: filters.gatewayInstance === 'all' ? undefined : filters.gatewayInstance,
    from: filters.from,
    to: filters.to
  };
  if (!search) return base;
  if (/^\d{14}[0-9A-Za-z]{12,}$/.test(search)) {
    return { ...base, requestId: search };
  }
  if (/^[0-9a-f]{32}$/i.test(search)) {
    return { ...base, traceId: search };
  }
  return { ...base, search };
}

export default function GatewayRequestTracesPage() {
  const mobile = useMobileForm();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { tid: tenantId } = useAdminRouteQuery();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tableState, setTableState] = useRemoteTableState({ defaultPageSize: 10 });
  const inEnterprise = Boolean(useContext(ManagementScopeContext)?.tenantId);
  const wide = Boolean(Grid.useBreakpoint().xl) && inEnterprise && !mobile;
  const filterAreaId = useId();
  const moreFiltersId = useId();
  const urlState = useMemo(() => gatewayTraceStateFromSearch(searchParams), [searchParams]);
  const traceFilters = useMemo(() => {
    // Cross-page drill-downs keep their requested range or the shared fallback.
    if (gatewayTraceSearchParams(urlState).size)
      return withDefaultGatewayTraceRange(urlState.filters);
    const [from, to] = traceRangePresets[0].value();
    return { ...urlState.filters, from: from.toISOString(), to: to.toISOString() };
  }, [urlState]);
  const preset = useMemo(
    () => tracePresetForRange(traceFilters.from, traceFilters.to),
    [traceFilters.from, traceFilters.to]
  );
  const traceQueryParams = useMemo(
    () => buildGatewayTraceQueryParams(traceFilters, tableState),
    [tableState, traceFilters]
  );
  const statisticsQueryParams = useMemo(() => {
    const rest = { ...traceQueryParams };
    delete rest.page;
    delete rest.pageSize;
    return {
      ...rest,
      interval: gatewayTraceStatisticsInterval(traceFilters.from, traceFilters.to)
    };
  }, [traceFilters.from, traceFilters.to, traceQueryParams]);
  const requestTracesQuery = useGatewayRequestTraces(traceQueryParams);
  // Do not keep previous statistics across filter changes — stale totals look like invented KPI.
  const statisticsQuery = useGatewayRequestTraceStatistics(statisticsQueryParams);
  const traces = requestTracesQuery.error ? [] : (requestTracesQuery.data?.data ?? []);
  const totalTraces = requestTracesQuery.data?.pagination?.total ?? traces.length;
  const statistics = statisticsQuery.error ? undefined : statisticsQuery.data;
  const totals = statistics?.totals;
  const byStatus = statistics?.byStatus ?? [];

  useEffect(() => {
    const hasFrom = Boolean(searchParams.get('from')?.trim());
    const hasTo = Boolean(searchParams.get('to')?.trim());
    if (hasFrom && hasTo) return;
    const next = new URLSearchParams(searchParams);
    if (!hasFrom && traceFilters.from) next.set('from', traceFilters.from);
    if (!hasTo && traceFilters.to) next.set('to', traceFilters.to);
    if (gatewayTraceSearchEquals(next, searchParams)) return;
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, traceFilters.from, traceFilters.to]);

  // Text filters apply after a pause in typing; a URL change from elsewhere (back, clear) replaces the draft.
  const urlTextKey = traceTextKey(traceFilters);
  const [textDraft, setTextDraft] = useState(() => traceTextFilters(traceFilters));
  const [seenTextKey, setSeenTextKey] = useState(urlTextKey);
  const [appliedTextKey, setAppliedTextKey] = useState(urlTextKey);
  if (seenTextKey !== urlTextKey) {
    setSeenTextKey(urlTextKey);
    if (urlTextKey !== appliedTextKey) {
      setAppliedTextKey(urlTextKey);
      setTextDraft(traceTextFilters(traceFilters));
    }
  }

  const applyFilters = useCallback(
    (patch: Partial<GatewayTraceQueryForm>) => {
      const filters = withDefaultGatewayTraceRange({ ...traceFilters, ...patch });
      setAppliedTextKey(traceTextKey(filters));
      const next = gatewayTraceSearchParams({ filters });
      if (tenantId) next.set('tid', tenantId);
      if (gatewayTraceSearchEquals(next, searchParams)) return;
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams, tenantId, traceFilters]
  );

  const draftTextKey = traceTextKey(textDraft);
  useEffect(() => {
    if (draftTextKey === urlTextKey) return;
    const timer = window.setTimeout(() => applyFilters(textDraft), 300);
    return () => window.clearTimeout(timer);
  }, [applyFilters, draftTextKey, textDraft, urlTextKey]);

  const hiddenFilterCount =
    [traceFilters.agentId, traceFilters.model, traceFilters.gatewayRevision].filter((value) =>
      value?.trim()
    ).length + (traceFilters.gatewayInstance !== 'all' ? 1 : 0);
  const filtersActive =
    hiddenFilterCount > 0 ||
    Boolean(traceFilters.keyword?.trim()) ||
    traceFilters.status !== 'all' ||
    traceFilters.callerType !== 'all';
  const [showDetails, setShowDetails] = useState(filtersActive || !preset);
  const summary = wide && !showDetails;
  const [moreOpen, setMoreOpen] = useState(hiddenFilterCount > 0);
  const [failedId, setFailedId] = useState<string>();

  const clearFilters = () => {
    setTextDraft(EMPTY_TRACE_TEXT);
    applyFilters({
      ...DEFAULT_GATEWAY_TRACE_FILTERS,
      model: undefined,
      from: traceFilters.from,
      to: traceFilters.to
    });
  };

  const applyRange = (range: [Dayjs, Dayjs]) =>
    applyFilters({ from: range[0].toISOString(), to: range[1].toISOString() });

  const refresh = () => {
    void requestTracesQuery.refetch();
    void statisticsQuery.refetch();
  };

  const detailHref = (requestId: string) =>
    rebaseAdminHref(traceDetailPath(tenantId, requestId), pathname);
  const detailState = { traceListSearch: searchParams.toString() };
  const openTraceDetail = (requestId: string) => {
    navigate(detailHref(requestId), { state: detailState });
  };

  const traceColumns: ProColumns<GatewayRequestTrace>[] = [
    {
      title: '模型',
      key: 'model',
      width: summary ? '27.3%' : undefined,
      render: (_value, record) => (
        <ModelCell
          trace={record}
          to={detailHref(record.requestId)}
          state={detailState}
          mobile={mobile}
          summary={summary}
        />
      )
    },
    {
      title: '用户',
      key: 'user',
      width: summary ? '18.75%' : 128,
      hideInTable: mobile,
      render: (_value, record) => <UserCell trace={record} />
    },
    {
      title: '调用方',
      key: 'caller',
      hideInTable: mobile,
      render: (_value, record) => <CallerCell trace={record} summary={summary} />
    },
    {
      title: 'Token',
      key: 'tokens',
      width: summary ? '16.8%' : 92,
      align: summary ? 'left' : 'right',
      hideInTable: mobile,
      render: (_value, record) => <TokenUsageCell trace={record} />
    },
    {
      title: '状态',
      key: 'result',
      width: summary ? '18.9%' : 142,
      render: (_value, record) => (
        <div className="gateway-request-cell">
          <StatusCell
            trace={record}
            summary={summary}
            onFailure={() => setFailedId(record.requestId)}
          />
          {mobile && (
            <span className="gateway-request-secondary">{formatListTime(record.createdAt)}</span>
          )}
        </div>
      )
    },
    {
      title: '时间',
      key: 'time',
      width: 156,
      hideInTable: mobile || summary,
      render: (_value, record) => (
        <TimeCell trace={record} to={detailHref(record.requestId)} state={detailState} />
      )
    },
    {
      title: '费用',
      key: 'cost',
      width: 92,
      align: 'right',
      hideInTable: mobile || summary,
      render: (_value, record) => (
        <CostValue costCents={record.costCents} currency={record.costCurrency} />
      )
    }
  ];

  const header = (
    <PageHeader
      title="模型请求"
      description={TRACE_PAGE_DESCRIPTION}
      actions={
        <IconButton
          label="刷新"
          icon={<RefreshCw size={16} aria-hidden />}
          loading={requestTracesQuery.isFetching || statisticsQuery.isFetching}
          onClick={refresh}
        />
      }
    />
  );

  if ([requestTracesQuery.error, statisticsQuery.error].some((error) => error?.status === 403)) {
    return (
      <ProPageContainer surface="admin" className="gateway-request-page">
        <div className="gateway-request-stack">
          {header}
          <PagePanel>
            <ContentState
              tone="warning"
              title="没有查看企业模型请求的权限"
              description="需要企业用量查看权限，请联系企业管理员开通后重试。"
              actions={<Button onClick={refresh}>重试</Button>}
            />
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  }

  const moreFilters = (
    <>
      <Input
        allowClear
        className="gateway-request-filter-text"
        aria-label="Agent ID"
        placeholder="Agent ID，例如 coding-api"
        value={textDraft.agentId}
        onChange={(event) =>
          setTextDraft((current) => ({ ...current, agentId: event.target.value }))
        }
      />
      <Input
        allowClear
        className="gateway-request-filter-text"
        aria-label="模型标识"
        placeholder="模型标识"
        value={textDraft.model}
        onChange={(event) => setTextDraft((current) => ({ ...current, model: event.target.value }))}
      />
      <Input
        allowClear
        className="gateway-request-filter-text"
        aria-label="网关版本"
        placeholder="网关版本，例如 89c09c12d3f8"
        value={textDraft.gatewayRevision}
        onChange={(event) =>
          setTextDraft((current) => ({ ...current, gatewayRevision: event.target.value }))
        }
      />
      <Select
        className="gateway-request-filter-select"
        aria-label="服务实例"
        value={traceFilters.gatewayInstance}
        options={gatewayInstanceOptions}
        onChange={(gatewayInstance: GatewayTraceQueryForm['gatewayInstance']) =>
          applyFilters({ gatewayInstance })
        }
      />
    </>
  );

  return (
    <ProPageContainer surface="admin" className="gateway-request-page">
      <div className="gateway-request-stack" data-enterprise={inEnterprise || undefined}>
        {header}
        <TraceStatisticsSummary
          totals={totals}
          period={
            preset?.label ??
            `${dayjs(traceFilters.from).format('MM-DD HH:mm')} – ${dayjs(traceFilters.to).format('MM-DD HH:mm')}`
          }
          loading={statisticsQuery.isLoading}
          failed={Boolean(statisticsQuery.error)}
          onRetry={() => void statisticsQuery.refetch()}
        />
        <TraceRequestTrend
          items={statistics?.trend}
          interval={statisticsQueryParams.interval}
          preset={preset}
          applyRange={applyRange}
          loading={statisticsQuery.isLoading}
          failed={Boolean(statisticsQuery.error)}
          onRetry={() => void statisticsQuery.refetch()}
        />
        <PagePanel
          title={preset && tableState.page === 1 ? '最近请求' : '请求列表'}
          flush
          className="gateway-request-list"
          data-summary={summary || undefined}
          extra={
            <div className="gateway-request-totals">
              {!summary && requestTracesQuery.data && (
                <span>共 {totalTraces.toLocaleString(interfaceLocale())} 条</span>
              )}
              {!summary && totals && (
                <>
                  <span title={`输入与输出合计 ${formatTokenCount(totals.totalTokens)}`}>
                    Token {formatCompactTokenCount(totals.totalTokens)}
                  </span>
                  <span
                    title={totals.costCents ? '按请求计费记录汇总' : '所选范围内没有计费金额记录'}
                  >
                    费用{' '}
                    {totals.costCents
                      ? formatTraceCost(
                          totals.costCents,
                          totals.costCurrency as GatewayRequestTrace['costCurrency']
                        )
                      : '—'}
                  </span>
                </>
              )}
              {wide && (
                <Button
                  type="text"
                  size="small"
                  icon={<SlidersHorizontal size={15} aria-hidden />}
                  aria-expanded={showDetails}
                  aria-controls={filterAreaId}
                  onClick={() => setShowDetails(!showDetails)}
                >
                  {showDetails
                    ? '收起筛选与明细'
                    : filtersActive
                      ? '筛选中 · 查看明细'
                      : '筛选与明细'}
                </Button>
              )}
            </div>
          }
        >
          <div id={filterAreaId}>
            {!summary && (
              <>
                <ListToolbar className="gateway-request-filters">
                  <UnifiedSearchInput
                    className="gateway-request-search"
                    aria-label="搜索请求"
                    placeholder="请求 ID、Trace ID、智能体或模型"
                    value={textDraft.keyword}
                    onChange={(keyword) => setTextDraft((current) => ({ ...current, keyword }))}
                  />
                  <Select
                    className="gateway-request-filter-select"
                    aria-label="状态"
                    value={traceFilters.status}
                    options={traceStatusOptions}
                    onChange={(status: GatewayTraceQueryForm['status']) => applyFilters({ status })}
                  />
                  <Select
                    className="gateway-request-filter-select"
                    aria-label="调用方"
                    value={traceFilters.callerType}
                    options={callerTypeOptions}
                    onChange={(callerType: GatewayTraceQueryForm['callerType']) =>
                      applyFilters({ callerType })
                    }
                  />
                  <DatePicker.RangePicker
                    className="gateway-request-range"
                    aria-label="时间范围"
                    showTime={{ format: 'HH:mm' }}
                    format="YYYY-MM-DD HH:mm"
                    allowClear={false}
                    presets={traceRangePresets}
                    value={
                      traceFilters.from && traceFilters.to
                        ? [dayjs(traceFilters.from), dayjs(traceFilters.to)]
                        : null
                    }
                    onChange={(range) => {
                      if (range?.[0] && range[1]) applyRange([range[0], range[1]]);
                    }}
                  />
                  {mobile ? (
                    moreFilters
                  ) : (
                    <Button
                      icon={<SlidersHorizontal size={16} aria-hidden />}
                      aria-expanded={moreOpen}
                      aria-controls={moreFiltersId}
                      onClick={() => setMoreOpen((open) => !open)}
                    >
                      {hiddenFilterCount > 0 ? `更多筛选 · ${hiddenFilterCount}` : '更多筛选'}
                    </Button>
                  )}
                  {filtersActive && (
                    <Button type="text" onClick={clearFilters}>
                      清除筛选
                    </Button>
                  )}
                </ListToolbar>
                {!mobile && moreOpen && (
                  <div
                    id={moreFiltersId}
                    role="group"
                    aria-label="更多筛选"
                    className="gateway-request-more-filters"
                  >
                    {moreFilters}
                  </div>
                )}
              </>
            )}
          </div>
          <DataProTable<GatewayRequestTrace>
            rowKey="requestId"
            className="gateway-request-table"
            columns={traceColumns}
            dataSource={traces}
            tableLayout="fixed"
            scroll={{ x: mobile ? undefined : 880 }}
            loading={requestTracesQuery.isLoading}
            cardBordered={false}
            search={false}
            options={false}
            toolBarRender={false}
            loadError={
              requestTracesQuery.error
                ? {
                    message: '请求列表加载失败',
                    onRetry: () => {
                      void requestTracesQuery.refetch();
                    }
                  }
                : null
            }
            pagination={{
              current: requestTracesQuery.data?.pagination?.current ?? tableState.page,
              pageSize: requestTracesQuery.data?.pagination?.pageSize ?? tableState.pageSize,
              total: totalTraces,
              showSizeChanger: false
            }}
            onChange={(pagination) => {
              setTableState({
                page: pagination.current ?? tableState.page,
                pageSize: pagination.pageSize ?? tableState.pageSize
              });
            }}
            onRow={(record) => ({
              onClick: (event) => {
                if ((event.target as Element).closest('a, button, input, [role="button"]')) return;
                openTraceDetail(record.requestId);
              },
              className: 'gateway-request-row'
            })}
            locale={{
              emptyText:
                requestTracesQuery.error || requestTracesQuery.isLoading ? (
                  ''
                ) : filtersActive ? (
                  <ContentState
                    title="没有符合条件的请求"
                    description="调整搜索词或筛选条件后再试。"
                    actions={<Button onClick={clearFilters}>清除筛选</Button>}
                  />
                ) : (
                  <ContentState
                    title="所选时间范围内没有请求"
                    description="模型网关收到请求后会记录在这里。"
                    actions={
                      <Button onClick={() => applyRange(traceRangePresets[3].value())}>
                        查看近 30 天
                      </Button>
                    }
                  />
                )
            }}
          />
        </PagePanel>
        {byStatus.some((item) => item.count > 0) && (
          <PagePanel title="状态分布">
            <TraceStatusDonutChart items={byStatus} />
          </PagePanel>
        )}
        {failedId && traces.some((trace) => trace.requestId === failedId) && (
          <TraceFailureDrawer
            requestId={failedId}
            onClose={() => setFailedId(undefined)}
            onOpen={() => openTraceDetail(failedId)}
          />
        )}
      </div>
    </ProPageContainer>
  );
}

const failureTabs = [
  { key: 'summary', label: '请求概览' },
  { key: 'chain', label: '执行链路' },
  { key: 'io', label: '输入输出' },
  { key: 'more', label: '更多信息' }
] as const;

const failureStageNames: Record<string, string> = {
  request_received: '网关接收',
  route_selected: '路由选择',
  authentication: '身份认证',
  model_inference: '模型推理',
  provider: '供应商响应',
  completed: '请求结束',
  failed: '请求失败',
  cancelled: '已取消'
};

function failureStageLabel(stage: string) {
  return Object.hasOwn(failureStageNames, stage) ? failureStageNames[stage] : '其他阶段';
}

function FailureSteps({ trace, onShow }: { trace: GatewayRequestTrace; onShow: () => void }) {
  const stages = trace.stageEvents?.length
    ? trace.stageEvents.map(({ stage, status }) => ({
        label: failureStageLabel(stage),
        status
      }))
    : (trace.spans ?? []).map((span) => ({ label: spanDisplayName(span), status: span.status }));
  if (!stages.length) return <Text type="secondary">未记录执行链路</Text>;
  return (
    <ListItemButton
      className="gateway-failure-steps"
      variant="cell"
      onClick={onShow}
      aria-label="查看完整执行链路"
    >
      {stages.slice(0, 3).map(({ label, status }, index) => {
        const tone = stageTone(status);
        const Icon = tone === 'ok' ? CircleCheck : tone === 'failed' ? OctagonAlert : CircleDashed;
        return (
          <span key={index} className="gateway-failure-step">
            {index > 0 && <ArrowRight size={16} aria-hidden />}
            <span data-tone={tone} title={label + ' · ' + stageStatusLabel(status)}>
              <Icon size={16} aria-hidden />
              <span>{label}</span>
            </span>
          </span>
        );
      })}
      {stages.length > 3 && <span>+{stages.length - 3}</span>}
    </ListItemButton>
  );
}

function TraceFailureDrawer({
  requestId,
  onClose,
  onOpen
}: {
  requestId: string;
  onClose: () => void;
  onOpen: () => void;
}) {
  const query = useGatewayRequestTrace(requestId);
  const trace = query.error ? undefined : query.data;
  const reason = trace && traceErrorPresentation(trace.errorReason, trace.errorMessage);
  const [tab, setTab] = useState<(typeof failureTabs)[number]['key']>('summary');
  const { tid } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const id = useId();
  const modelPath = trace && failedTraceModelConfigPath(tid, trace);
  const providerPath =
    tid && trace?.provider?.trim()
      ? tenantRoute(tid, 'endpoints', { q: trace.provider })
      : undefined;
  const hasLinks = Boolean(modelPath || providerPath);
  const go = (path: string) => {
    onClose();
    navigate(rebaseAdminHref(path, pathname));
  };
  const showSteps = () => {
    setTab('chain');
    document.getElementById(id + '-chain-tab')?.focus();
  };
  return (
    <EnterpriseAnalysisDrawer
      icon={<Activity className="gateway-failure-icon" size={24} aria-hidden />}
      date={
        trace &&
        dayjs(trace.createdAt).format(
          dayjs(trace.createdAt).isSame(dayjs(), 'year')
            ? 'M 月 D 日  HH 时 mm 分'
            : 'YYYY 年 M 月 D 日 HH 时 mm 分'
        )
      }
      title="模型请求失败详情"
      onClose={onClose}
      footer={
        <div className="enterprise-analysis-footer gateway-failure-footer">
          <Button type="text" inline onClick={onClose}>
            返回列表
          </Button>
          {modelPath && (
            <Button
              color="primary"
              variant={providerPath ? 'outlined' : 'solid'}
              onClick={() => go(modelPath)}
            >
              查看模型配置
            </Button>
          )}
          {providerPath && (
            <Button type="primary" onClick={() => go(providerPath)}>
              检查供应商
            </Button>
          )}
          {!hasLinks && (
            <Button type="primary" onClick={onOpen}>
              查看完整请求
            </Button>
          )}
        </div>
      }
    >
      {trace && reason ? (
        <div className="gateway-failure-content">
          <div role="alert" className="gateway-failure-banner">
            <OctagonAlert size={22} aria-hidden />
            <div>
              <h3>{reason.title}</h3>
              <p>
                {trace.errorReason === 'provider_unavailable'
                  ? '未能从供应商获取有效结果。请检查供应商的服务状态和该模型的渠道配置。'
                  : reason.description}
              </p>
            </div>
          </div>
          <ViewTabs
            id={id}
            panelId={id + '-panel'}
            label="请求详情"
            value={tab}
            items={failureTabs}
            onChange={setTab}
            appearance="segmented"
          />
          <div id={id + '-panel'} role="tabpanel" aria-labelledby={id + '-' + tab + '-tab'}>
            {tab === 'summary' && (
              <>
                <div className="enterprise-detail-facts">
                  <FieldGrid
                    columns={1}
                    items={[
                      { label: '模型', value: trace.platformModel || trace.modelName },
                      { label: '供应商', value: trace.provider },
                      { label: '发起人', value: userIdentity(trace).name },
                      { label: '调用方', value: resolveCallerPresentation(trace).name },
                      { label: 'HTTP 状态码', value: trace.statusCode || null },
                      {
                        label: '错误原因',
                        value: trace.errorReason ? gatewayTraceReasonLabel(trace.errorReason) : null
                      }
                    ]}
                  />
                </div>
                <div className="gateway-failure-label">
                  <h3>执行链路</h3>
                  {hasLinks && (
                    <Button type="link" inline onClick={onOpen}>
                      查看完整请求
                      <ChevronRight size={14} aria-hidden />
                    </Button>
                  )}
                </div>
                <FailureSteps trace={trace} onShow={showSteps} />
              </>
            )}
            {tab === 'chain' && <TraceChain trace={trace} />}
            {tab === 'io' && (
              <TraceIORecord
                trace={trace}
                request={recordFromSnapshot(trace.requestSnapshot)}
                response={recordFromSnapshot(trace.responseSnapshot)}
              />
            )}
            {tab === 'more' && <TraceModelRouteRecord trace={trace} />}
          </div>
        </div>
      ) : query.isLoading ? (
        <ContentState busy title="正在加载请求详情" />
      ) : (
        <ContentState
          tone="error"
          title={query.error?.status === 403 ? '无权查看企业模型请求' : '请求详情加载失败'}
          actions={<Button onClick={() => void query.refetch()}>重试</Button>}
        />
      )}
    </EnterpriseAnalysisDrawer>
  );
}

function traceInfoFields(trace: GatewayRequestTrace) {
  return [
    { label: '用户', value: userIdentity(trace).name },
    { label: '调用方', value: resolveCallerPresentation(trace).name },
    { label: '模式', value: trace.streaming ? '流式' : '非流式' },
    { label: '耗时', value: formatTraceLatency(trace) }
  ];
}

export function TraceDetail({
  fromMonitor = false,
  tenantId,
  trace,
  back,
  actions,
  selectedSpanId,
  onSelectSpan,
  onOpenSpan
}: {
  fromMonitor?: boolean;
  tenantId: string;
  trace: GatewayRequestTrace;
  back?: MobileBack;
  actions?: ReactNode;
  selectedSpanId?: string;
  onSelectSpan?: (spanId: string) => void;
  onOpenSpan?: (spanId: string) => void;
}) {
  const location = useLocation();
  const request = recordFromSnapshot(trace.requestSnapshot);
  const response = recordFromSnapshot(trace.responseSnapshot);
  const user = userIdentity(trace);
  const agentContextItems = agentContextSummaryItems(trace, request);
  const firstChunkLatency = millisecondsSummary(
    snapshotField(response, 'firstChunkLatencyMs', 'first_chunk_latency_ms')
  );
  const error = traceErrorPresentation(trace.errorReason, trace.errorMessage);
  const modelConfigPath = failedTraceModelConfigPath(tenantId, trace);
  const spanCount = trace.spans?.length ?? 0;
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const view = fromMonitor ? null : params.get('traceView');
  const chainRoot = useRef<HTMLDivElement>(null);
  const summaryRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    summaryRoot.current?.closest('.console-page-scroll')?.scrollTo?.(0, 0);
  }, [view]);
  const openSection = (key: 'io' | 'llm') => {
    const next = new URLSearchParams(params);
    next.set('traceView', key);
    setParams(next, { state: { ...location.state, traceViewSource: trace.requestId } });
  };

  if (view === 'io' || view === 'llm') {
    const close = () => {
      if (location.state?.traceViewSource === trace.requestId) return navigate(-1);
      const next = new URLSearchParams(params);
      next.delete('traceView');
      setParams(next, { replace: true, state: location.state });
    };
    if (view === 'llm') return <LLMContextTimeline requestId={trace.requestId} onBack={close} />;
    const input = hasMeaningfulSnapshot(trace.requestSnapshot)
      ? protocolRequestItems(request, trace)
      : [];
    const output = hasMeaningfulSnapshot(trace.responseSnapshot)
      ? protocolResponseItems(response, trace)
      : [];
    const preview = (items: Array<[string, string]>) => (
      <div className="gateway-summary-preview">
        {items.length
          ? items.map(([label, value]) => (
              <div key={label}>
                {label} · {value}
              </div>
            ))
          : '未记录摘要'}
      </div>
    );
    return (
      <div className="enterprise-detail-grid" ref={summaryRoot}>
        <PagePanel className="model-detail-shortcuts">
          <EnterpriseDetailHeader
            icon={Activity}
            title="请求与响应"
            description={[formatDateTime(trace.createdAt), trace.platformModel || trace.modelName]
              .filter(Boolean)
              .join(' · ')}
          />
          <FieldGrid
            columns={1}
            items={[
              { label: '请求模式', value: trace.streaming ? '流式' : '普通' },
              {
                label: '内容格式',
                value: input.length || output.length ? 'JSON 结构摘要' : '未记录'
              },
              { label: '输入摘要', value: preview(input) },
              { label: '输出摘要', value: preview(output) },
              {
                label: '采集状态',
                value:
                  input.length || output.length ? '仅记录结构摘要，不保存正文。' : '没有采集摘要。'
              }
            ]}
          />
          <footer className="enterprise-detail-actions">
            <EnterpriseDetailBack onBack={close} />
            <Button type="primary" onClick={close}>
              返回请求详情
            </Button>
          </footer>
        </PagePanel>
        <ModelInfoPanel
          items={traceInfoFields(trace)}
          actions={[{ label: '查看原始上下文', onClick: () => openSection('llm') }]}
        />
      </div>
    );
  }

  const span =
    trace.spans?.find((item) => item.spanId === selectedSpanId) ??
    trace.spans?.find((item) => item.kind === 'llm') ??
    trace.spans?.[0];
  const showChain = () => {
    chainRoot.current?.focus({ preventScroll: true });
    chainRoot.current?.scrollIntoView({ block: 'start' });
  };
  const showSpan = span && onOpenSpan ? () => onOpenSpan(span.spanId) : showChain;
  const chain = (
    <TraceChain
      trace={trace}
      selectedSpanId={selectedSpanId}
      onSelectSpan={onSelectSpan}
      onOpenSpan={onOpenSpan}
    />
  );

  return (
    <div className="gateway-trace-detail">
      {fromMonitor && (
        <>
          {' '}
          <PageHeader
            back={back}
            mobileTitle="content"
            title={traceTitle(trace)}
            meta={
              <>
                <TraceStatusTags trace={trace} />
                <span className="gateway-trace-identity">
                  请求 ID
                  <CopyableText className="gateway-trace-id" value={trace.requestId}>
                    {shortId(trace.requestId)}
                  </CopyableText>
                </span>
              </>
            }
            actions={
              modelConfigPath || actions ? (
                <>
                  {actions}
                  {modelConfigPath ? (
                    <Link to={rebaseAdminHref(modelConfigPath, location.pathname)}>
                      打开模型配置
                    </Link>
                  ) : null}
                </>
              ) : undefined
            }
          />
          <TraceMetricStrip trace={trace} firstChunkLatency={firstChunkLatency} />
        </>
      )}
      {trace.errorReason || trace.errorMessage ? (
        <Alert
          className="gateway-trace-error"
          type="error"
          showIcon
          title={error.title}
          description={error.description}
        />
      ) : null}

      <div className={fromMonitor ? undefined : 'enterprise-detail-grid'}>
        <div className="gateway-trace-panels">
          {!fromMonitor && (
            <>
              <PagePanel className="model-detail-shortcuts">
                <EnterpriseDetailHeader
                  icon={Activity}
                  title={traceTitle(trace)}
                  description={['模型请求', trace.statusCode && 'HTTP ' + trace.statusCode]
                    .filter(Boolean)
                    .join(' · ')}
                  meta={<TraceStatusTags trace={trace} />}
                />
                <FieldGrid
                  columns={1}
                  items={[
                    { label: '请求时间', value: formatDateTime(trace.createdAt) },
                    { label: '模型', value: trace.platformModel || trace.modelName },
                    { label: '供应商', value: trace.provider },
                    {
                      label: '执行链路',
                      value: (
                        <ModelDetailShortcut onClick={showChain}>
                          {span ? spanDisplayName(span) : '查看链路'}
                        </ModelDetailShortcut>
                      )
                    },
                    {
                      label: '更多信息',
                      value: (
                        <ModelDetailShortcut onClick={() => openSection('io')}>
                          输入与输出
                        </ModelDetailShortcut>
                      )
                    },
                    {
                      label: '原始上下文',
                      value: (
                        <ModelDetailShortcut onClick={() => openSection('llm')}>
                          查看上下文
                        </ModelDetailShortcut>
                      )
                    },
                    {
                      label: '请求 ID',
                      value: (
                        <CopyableText className="gateway-trace-id" value={trace.requestId}>
                          {shortId(trace.requestId)}
                        </CopyableText>
                      )
                    }
                  ]}
                />
                <footer className="enterprise-detail-actions">
                  {back && <EnterpriseDetailBack label={back.label} onBack={back.onBack} />}
                  {actions}
                  {modelConfigPath && (
                    <Link to={rebaseAdminHref(modelConfigPath, location.pathname)}>
                      打开模型配置
                    </Link>
                  )}
                  <Button type="primary" onClick={showSpan}>
                    {span && onOpenSpan ? '查看步骤' : '查看链路'}
                  </Button>
                </footer>
              </PagePanel>
              <div ref={chainRoot} tabIndex={-1}>
                <PagePanel
                  title="执行链路"
                  className="gateway-trace-chain"
                  extra={
                    spanCount ? (
                      <Text type="secondary">
                        {spanCount} 个步骤 · 总耗时 {formatTraceLatency(trace)}
                      </Text>
                    ) : undefined
                  }
                >
                  {chain}
                </PagePanel>
              </div>
            </>
          )}

          {!fromMonitor && <TraceMetricStrip trace={trace} firstChunkLatency={firstChunkLatency} />}
          <PagePanel title={fromMonitor ? '更多信息' : '详细记录'} className="gateway-trace-more">
            <Tabs
              defaultActiveKey={fromMonitor ? 'caller' : 'io'}
              items={[
                ...(fromMonitor ? [{ key: 'chain', label: '执行链路', children: chain }] : []),
                {
                  key: 'io',
                  label: '输入输出',
                  children: <TraceIORecord trace={trace} request={request} response={response} />
                },
                {
                  key: 'caller',
                  label: '调用方',
                  children: <TraceCallerRecord trace={trace} user={user} />
                },
                {
                  key: 'route',
                  label: '模型与路由',
                  children: <TraceModelRouteRecord trace={trace} />
                },
                {
                  key: 'usage',
                  label: '用量与时间',
                  children: <TraceUsageTimeRecord trace={trace} />
                },
                {
                  key: 'identity',
                  label: '标识与状态',
                  children: <TraceIdentityRecord trace={trace} />
                },
                {
                  key: 'llm',
                  label: '原始上下文',
                  children: <LLMContextTimeline requestId={trace.requestId} />
                },
                ...(agentContextItems.length > 0
                  ? [
                      {
                        key: 'agent',
                        label: '智能体上下文',
                        children: (
                          <FieldGrid
                            items={agentContextItems.map(([label, value]) => ({
                              label,
                              value,
                              wide: true
                            }))}
                          />
                        )
                      }
                    ]
                  : []),
                { key: 'raw', label: '完整记录', children: <JsonPreview value={trace} /> }
              ]}
            />
          </PagePanel>
        </div>
        {!fromMonitor && (
          <ModelInfoPanel
            items={traceInfoFields(trace)}
            actions={[
              { label: '查看输入输出', onClick: () => openSection('io') },
              { label: '查看原始上下文', onClick: () => openSection('llm') }
            ]}
          />
        )}
      </div>
    </div>
  );
}

function TraceChain({
  trace,
  selectedSpanId,
  onSelectSpan,
  onOpenSpan
}: {
  trace: GatewayRequestTrace;
  selectedSpanId?: string;
  onSelectSpan?: (spanId: string) => void;
  onOpenSpan?: (spanId: string) => void;
}) {
  if (trace.spans?.length) {
    return (
      <SpanWaterfall
        spans={trace.spans}
        selectedSpanId={selectedSpanId}
        onSelectSpan={onSelectSpan}
        onOpenSpan={onOpenSpan}
      />
    );
  }
  if (trace.stageEvents?.length) return <StageTimeline stages={trace.stageEvents} />;
  return (
    <ContentState
      title="未记录执行链路"
      description="这条请求写入时没有采集阶段和步骤数据；已记录的字段可在下方“更多信息”中查看。"
    />
  );
}

function TraceStatusTags({ trace }: { trace: GatewayRequestTrace }) {
  const failed = trace.status === 'failed' || trace.statusCode >= 400;
  return (
    <>
      <Tag color={traceStatusColor(trace)} variant="filled">
        {traceStatusLabel(trace)}
        {failed && trace.statusCode ? ` ${trace.statusCode}` : ''}
      </Tag>
      <Tag variant="filled">{trace.streaming ? '流式' : '非流式'}</Tag>
    </>
  );
}

/** Full-page step view; shares facts and presentation with the request inspector. */
export function TraceSpanDetail({
  trace,
  span,
  back,
  requestPath,
  spanPath
}: {
  trace: GatewayRequestTrace;
  span: GatewayRequestTraceSpan;
  back: MobileBack;
  requestPath: string;
  spanPath: (spanId: string) => string;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const parent = trace.spans?.find((item) => item.spanId === span.parentSpanId);
  const children = (trace.spans ?? []).filter(
    (item) => item.parentSpanId === span.spanId && item.spanId !== span.spanId
  );
  const timing = useMemo(
    () => buildSpanGantt(trace.spans ?? []).rows.find((row) => row.spanId === span.spanId),
    [span.spanId, trace.spans]
  );
  const firstChunkLatency = millisecondsSummary(
    snapshotField(span.attributes ?? {}, 'firstChunkLatencyMs', 'first_chunk_latency_ms')
  );
  const spanLink = (item: GatewayRequestTraceSpan) => (
    <Link
      key={item.spanId}
      className="gateway-link"
      state={location.state}
      to={spanPath(item.spanId)}
    >
      {spanDisplayName(item)}
    </Link>
  );

  return (
    <div className="gateway-trace-detail">
      {span.errorReason || span.errorMessage ? (
        <Alert
          type="error"
          showIcon
          title={span.errorReason ? gatewayTraceReasonLabel(span.errorReason) : '步骤执行失败'}
          description={gatewayTraceMessage(span.errorMessage)}
        />
      ) : null}

      <div className="enterprise-detail-grid">
        <div className="gateway-trace-panels">
          <PagePanel className="model-detail-shortcuts" aria-label="调用关系">
            <EnterpriseDetailHeader
              icon={Activity}
              title={spanDisplayName(span)}
              description={trace.platformModel || trace.modelName}
              meta={<SpanTags span={span} />}
            />
            <FieldGrid
              columns={1}
              items={[
                { label: '操作', value: span.name },
                {
                  label: '所属请求',
                  value: (
                    <Link className="gateway-link" to={requestPath} state={location.state}>
                      {traceTitle(trace)}
                    </Link>
                  )
                },
                { label: '上级步骤', value: parent ? spanLink(parent) : null },
                { label: '开始时间', value: formatDateTime(span.startedAt) },
                {
                  label: '完成时间',
                  value: span.endedAt ? formatDateTime(span.endedAt) : '未完成或未记录'
                },
                {
                  label: '持续时间',
                  value: formatSpanDuration(timing?.durationMs ?? span.durationMs)
                },
                {
                  label: '输入 Token',
                  value: span.totalTokens ? formatTokenCount(span.promptTokens) : null
                },
                {
                  label: '输出 Token',
                  value: span.totalTokens ? formatTokenCount(span.completionTokens) : null
                },
                {
                  label: '下级步骤',
                  wide: true,
                  value: children.length ? (
                    <span className="gateway-span-links">{children.map(spanLink)}</span>
                  ) : null
                }
              ]}
            />
            <footer className="enterprise-detail-actions">
              <Button type="primary" aria-label={back.label} onClick={back.onBack}>
                返回请求详情
              </Button>
            </footer>
          </PagePanel>
          <MetricGrid label="步骤指标">
            <MetricCard
              label="耗时"
              icon={Timer}
              value={formatSpanDuration(timing?.durationMs ?? span.durationMs)}
              meta={
                firstChunkLatency
                  ? `首包 ${firstChunkLatency}`
                  : timing
                    ? `请求开始后 ${formatSpanDuration(timing.offsetMs)} 开始`
                    : '未记录开始时间'
              }
            />
            <MetricCard
              label="Token"
              icon={usageMetricIcons.tokens}
              unavailable={!span.totalTokens}
              value={span.totalTokens ? formatTokenCount(span.totalTokens) : null}
              meta={
                span.totalTokens
                  ? `输入 ${formatTokenCount(span.promptTokens)} · 输出 ${formatTokenCount(span.completionTokens)}`
                  : '此步骤没有单独记录 Token 用量'
              }
            />
            <MetricCard
              label="费用"
              icon={usageMetricIcons.cost}
              unavailable={!span.costCents}
              value={span.costCents ? formatTraceCost(span.costCents, span.costCurrency) : null}
              meta={span.costCents ? '此步骤的计费金额' : '此步骤没有计费金额记录'}
            />
          </MetricGrid>

          <PagePanel title="步骤记录" className="gateway-span-record">
            <SpanFacts span={span} offsetMs={timing?.offsetMs} />
          </PagePanel>
        </div>
        <ModelInfoPanel
          items={traceInfoFields(trace)}
          actions={[
            {
              label: '查看输入输出',
              onClick: () => {
                const target = new URL(requestPath, window.location.origin);
                target.searchParams.set('traceView', 'io');
                navigate(target.pathname + target.search, { state: location.state });
              }
            }
          ]}
        />
      </div>
    </div>
  );
}

function traceTitle(trace: GatewayRequestTrace) {
  const caller = resolveCallerPresentation(trace);
  const model = trace.platformModel?.trim() || trace.modelName?.trim();
  const who = caller.label === '归因数据异常' ? '模型请求' : caller.name;
  return model ? `${who} · ${model}` : who;
}

function traceTokenValue(trace: GatewayRequestTrace, count: number) {
  return count > 0 || recordFromSnapshot(trace.responseSnapshot).usageReported === true
    ? formatTokenCount(count)
    : '未返回';
}

function TraceMetricStrip({
  trace,
  firstChunkLatency
}: {
  trace: GatewayRequestTrace;
  firstChunkLatency?: string;
}) {
  const latency = formatTraceLatency(trace);
  const tokens = traceTokenValue(trace, trace.totalTokens);
  return (
    <MetricGrid label="请求指标">
      <MetricCard
        label="耗时"
        icon={Timer}
        unavailable={latency === '耗时未记录'}
        value={latency === '耗时未记录' ? null : latency}
        meta={latency === '耗时未记录' ? '耗时未记录' : `开始于 ${formatDateTime(trace.createdAt)}`}
      />
      <MetricCard
        label="首包"
        icon={Activity}
        unavailable={!firstChunkLatency}
        value={firstChunkLatency}
        meta={
          trace.streaming
            ? firstChunkLatency
              ? '流式响应的首个数据块'
              : '未记录首包耗时'
            : '非流式请求没有首包'
        }
      />
      <MetricCard
        label="Token"
        icon={usageMetricIcons.tokens}
        unavailable={tokens === '未返回'}
        value={tokens === '未返回' ? null : tokens}
        meta={
          tokens === '未返回'
            ? '上游未返回用量'
            : `输入 ${formatTokenCount(trace.promptTokens)} · 输出 ${formatTokenCount(trace.completionTokens)}`
        }
      />
      <MetricCard
        label="费用"
        icon={usageMetricIcons.cost}
        unavailable={!trace.costCents}
        value={trace.costCents ? formatTraceCost(trace.costCents, trace.costCurrency) : null}
        meta={trace.costCents ? '按请求计费记录' : NO_COST_RECORD}
      />
    </MetricGrid>
  );
}

function LLMContextTimeline({ requestId, onBack }: { requestId: string; onBack?: () => void }) {
  const [cursor, setCursor] = useState({ requestId, afterId: 0 });
  const [loadedPage, setLoadedPage] = useState<GatewayLLMContextPage>();
  const afterId = cursor.requestId === requestId ? cursor.afterId : 0;
  const contextQuery = useGatewayLLMContext(
    requestId,
    { afterId, limit: 100 },
    { enabled: Boolean(requestId) }
  );
  const currentPage = contextQuery.data?.requestId === requestId ? contextQuery.data : undefined;

  useEffect(() => {
    if (!currentPage) return;
    setLoadedPage((previous) => ({
      ...currentPage,
      data: mergeLLMPayloads(
        previous?.requestId === requestId ? previous.data : [],
        currentPage.data
      )
    }));
  }, [currentPage, requestId]);

  const previousPage = loadedPage?.requestId === requestId ? loadedPage : undefined;
  const payloads = useMemo(
    () => mergeLLMPayloads(previousPage?.data ?? [], currentPage?.data ?? []),
    [currentPage?.data, previousPage?.data]
  );
  const capture = currentPage?.capture ?? previousPage?.capture;
  const pagination = currentPage?.pagination ?? previousPage?.pagination;
  const isInitialLoading = contextQuery.isLoading && payloads.length === 0;
  const captured = Boolean(capture && capture.status !== 'unavailable');

  if (contextQuery.error?.status === 403 || contextQuery.error?.status === 401) {
    const title = '无权查看企业模型请求';
    const description = '请联系管理员开通企业用量查看权限，再重试。';
    const retry = <Button onClick={() => void contextQuery.refetch()}>重试</Button>;
    return onBack ? (
      <EnterpriseResult
        title={title}
        description={description}
        actions={
          <>
            <Button onClick={onBack}>返回上一级</Button>
            {retry}
          </>
        }
      >
        <FieldGrid columns={1} items={[{ label: '权限', value: '企业用量查看' }]} />
      </EnterpriseResult>
    ) : (
      <ContentState tone="warning" title={title} description={description} actions={retry} />
    );
  }

  const content = (
    <div className="gateway-llm-context">
      {captured && capture ? <LLMCaptureSummary summary={capture} /> : null}
      <LLMCaptureNotice summary={capture} />

      {contextQuery.error ? (
        <ContentState
          tone="error"
          title="原始上下文加载失败"
          description={contextQuery.error.message}
          actions={<Button onClick={() => void contextQuery.refetch()}>重试</Button>}
        />
      ) : isInitialLoading ? (
        <ContentState busy title="正在读取原始上下文" />
      ) : payloads.length === 0 ? (
        capture?.status === 'pending' ? (
          <ContentState
            title="原始上下文尚未写入"
            description="网关仍在写入这条请求的载荷。"
            actions={<Button onClick={() => void contextQuery.refetch()}>刷新</Button>}
          />
        ) : captured ? (
          <ContentState
            title="归档中没有可查看的正文"
            description="这条请求来自旧版网关的归档，只保留了上方的采集摘要，请求与响应正文没有随归档保存。"
          />
        ) : (
          <ContentState
            title="没有原始模型上下文"
            description="KeeCo 模型网关不保存发往模型的请求正文和模型返回的响应正文。只有从旧版网关归档的请求保留了采集摘要，这条请求没有。"
          />
        )
      ) : (
        <Timeline
          className="gateway-llm-timeline"
          aria-label="模型原始上下文时间线"
          items={payloads.map((payload) => ({
            key: String(payload.id),
            color: payload.isTerminal ? 'gray' : payload.kind === 'llm_request' ? 'blue' : 'green',
            content: <LLMPayloadTimelineItem requestId={requestId} payload={payload} />
          }))}
        />
      )}

      {pagination?.hasMore ? (
        <Button
          className="gateway-llm-more"
          loading={contextQuery.isFetching}
          aria-label="加载更多上下文"
          onClick={() => setCursor({ requestId, afterId: Math.max(0, pagination.nextAfterId) })}
        >
          加载更多
        </Button>
      ) : null}
    </div>
  );
  if (!onBack) return content;
  return (
    <div className="gateway-trace-detail">
      <PageHeader title="原始上下文" mobileTitle="content" back={{ label: '返回上一级', onBack }} />
      <PagePanel>{content}</PagePanel>
    </div>
  );
}

function LLMCaptureSummary({ summary }: { summary: GatewayLLMCaptureSummary }) {
  return (
    <FieldGrid
      items={[
        {
          label: '采集状态',
          value: (
            <Tag color={llmCaptureStatusColor(summary.status)} variant="filled">
              {llmCaptureStatusLabel(summary.status)}
            </Tag>
          )
        },
        {
          label: '采集字节',
          value: `请求 ${formatByteCount(summary.requestBytes)} · 响应 ${formatByteCount(summary.responseBytes)}${
            summary.responseChunks ? ` · ${summary.responseChunks} 个响应分片` : ''
          }`
        },
        // The trace archive records when the capture finished; a completed capture
        // must not look identical to one still pending.
        summary.completedAt && {
          label: '采集完成',
          value: <time dateTime={summary.completedAt}>{formatDateTime(summary.completedAt)}</time>
        }
      ]}
    />
  );
}

function LLMCaptureNotice({ summary }: { summary?: GatewayLLMCaptureSummary }) {
  if (!summary || summary.status === 'complete' || summary.status === 'unavailable') return null;
  if (summary.status === 'failed') {
    return (
      <Alert
        type="warning"
        showIcon
        title="Trace 采集不完整"
        description={summary.error || '已写入部分字节仍可查看'}
      />
    );
  }
  return <Alert type="info" showIcon title="采集中" description="刷新可看到新载荷" />;
}

function LLMPayloadTimelineItem({
  requestId,
  payload
}: {
  requestId: string;
  payload: GatewayLLMPayload;
}) {
  return (
    <div className="gateway-llm-timeline-item">
      <Flex align="center" gap={6} wrap>
        <Tag
          color={payload.kind === 'llm_request' ? 'blue' : payload.isTerminal ? 'default' : 'green'}
          variant="filled"
          title={payload.kind}
        >
          {llmPayloadKindLabel(payload.kind)}
        </Tag>
        <Text code strong>
          {payload.kind}
        </Text>
        <Tag variant="filled">#{payload.sequence}</Tag>
        {payload.isStream ? <Tag variant="filled">流式</Tag> : null}
      </Flex>
      <Text type="secondary">
        {formatDateTime(payload.observedAt)} · {payload.protocol || '—'} ·{' '}
        {formatByteCount(payload.byteLength)}
      </Text>
      {payload.isTerminal ? null : (
        <Collapse
          size="small"
          className="gateway-llm-payload-collapse"
          defaultActiveKey={payload.sequence === 0 ? ['payload'] : []}
          items={[
            {
              key: 'payload',
              label: '载荷',
              children: <LLMPayloadViewer requestId={requestId} payload={payload} />
            }
          ]}
        />
      )}
    </div>
  );
}

function LLMPayloadViewer({
  requestId,
  payload
}: {
  requestId: string;
  payload: GatewayLLMPayload;
}) {
  const decoded = useMemo(() => decodeLLMPayload(payload), [payload]);
  const sseFrames = useMemo(
    () =>
      decoded.text && isEventStreamMedia(payload.mediaType) ? parseSSEFrames(decoded.text) : [],
    [decoded.text, payload.mediaType]
  );
  if (!decoded.bytes) {
    return <Alert type="error" showIcon title="载荷 Base64 无法解码" description={decoded.error} />;
  }

  const defaultTab = decoded.formattedJSON ? 'formatted' : sseFrames.length > 0 ? 'sse' : 'raw';

  return (
    <Space orientation="vertical" size={8} className="gateway-llm-payload-viewer">
      <Flex gap={8} wrap align="center">
        <Button
          size="small"
          aria-label="下载原始字节"
          onClick={() => downloadLLMPayload(requestId, payload, decoded.bytes!)}
        >
          下载原始字节
        </Button>
        {decoded.text !== undefined ? (
          <Text copyable={{ text: decoded.text }} type="secondary">
            复制原始文本
          </Text>
        ) : null}
        {decoded.formattedJSON ? (
          <Text copyable={{ text: decoded.formattedJSON }} type="secondary">
            复制 JSON
          </Text>
        ) : null}
        <Tooltip title={payload.sha256}>
          <Text copyable={{ text: payload.sha256 }} type="secondary">
            SHA-256 {payload.sha256.slice(0, 12)}…
          </Text>
        </Tooltip>
      </Flex>

      {decoded.lengthMismatch ? (
        <Alert
          type="warning"
          showIcon
          title="载荷长度校验异常"
          description={`接口声明 ${payload.byteLength} 字节，实际解码 ${decoded.bytes.byteLength} 字节。`}
        />
      ) : null}

      {decoded.text === undefined ? (
        <Alert
          type="info"
          showIcon
          title="二进制原始载荷"
          description="该载荷不是有效 UTF-8 文本，请下载原始文件查看。"
        />
      ) : (
        <Tabs
          size="small"
          defaultActiveKey={defaultTab}
          className="gateway-llm-payload-tabs"
          items={[
            ...(decoded.formattedJSON
              ? [
                  {
                    key: 'formatted',
                    label: 'JSON',
                    children: (
                      <pre className="gateway-llm-payload-preview">{decoded.formattedJSON}</pre>
                    )
                  }
                ]
              : []),
            ...(sseFrames.length > 0
              ? [
                  {
                    key: 'sse',
                    label: `SSE (${sseFrames.length})`,
                    children: (
                      <Timeline
                        className="gateway-sse-timeline"
                        aria-label="SSE 事件时间线"
                        items={sseFrames.map((frame, index) => ({
                          key: `${index}-${frame.event || 'message'}`,
                          color: 'blue',
                          content: (
                            <Space orientation="vertical" size={4} className="gateway-sse-frame">
                              <Flex gap={6} wrap>
                                <Tag variant="filled">{frame.event || 'message'}</Tag>
                                {frame.id ? <Tag variant="filled">id {frame.id}</Tag> : null}
                              </Flex>
                              <pre className="gateway-llm-payload-preview gateway-sse-frame-body">
                                {frame.data || '(空 data)'}
                              </pre>
                            </Space>
                          )
                        }))}
                      />
                    )
                  }
                ]
              : []),
            {
              key: 'raw',
              label: '原始文本',
              children: <pre className="gateway-llm-payload-preview">{decoded.text}</pre>
            }
          ]}
        />
      )}
    </Space>
  );
}

function TraceIdentityRecord({ trace }: { trace: GatewayRequestTrace }) {
  const error = traceErrorPresentation(trace.errorReason, trace.errorMessage);
  const failed = Boolean(trace.errorReason || trace.errorMessage);
  return (
    <div className="gateway-trace-record">
      <DetailSection title="标识">
        <FieldGrid
          items={[
            { label: '请求 ID', value: trace.requestId, copy: true },
            { label: 'Trace ID', value: trace.traceId, copy: true },
            { label: '企业 ID', value: trace.tenantId, copy: true },
            { label: '团队 ID', value: trace.teamId, copy: true },
            { label: '实例 ID', value: trace.instanceId, copy: true },
            { label: '操作', value: trace.operation?.trim() }
          ]}
        />
      </DetailSection>
      <DetailSection title="状态">
        <FieldGrid
          items={[
            {
              label: '结果',
              value: (
                <span className="gateway-inline-facts">
                  <Tag color={traceStatusColor(trace)} variant="filled">
                    {traceStatusLabel(trace)}
                  </Tag>
                  <Text type="secondary">
                    {trace.status ? gatewayTraceReasonLabel(trace.status) : '—'}
                  </Text>
                </span>
              )
            },
            { label: 'HTTP 状态码', value: trace.statusCode || null },
            {
              label: '结束阶段',
              value: trace.stage?.trim() ? failureStageLabel(trace.stage.trim()) : null
            },
            { label: '请求模式', value: trace.streaming ? '流式' : '非流式' },
            failed && {
              label: '错误原因',
              value: trace.errorReason?.trim() ? gatewayTraceReasonLabel(trace.errorReason) : null
            },
            failed && { label: '错误说明', value: error.description, wide: true }
          ]}
        />
      </DetailSection>
    </div>
  );
}

function TraceCallerRecord({
  trace,
  user
}: {
  trace: GatewayRequestTrace;
  user: ReturnType<typeof userIdentity>;
}) {
  const caller = resolveCallerPresentation(trace);
  return (
    <div className="gateway-trace-record">
      <DetailSection title="调用方">
        <FieldGrid
          items={[
            {
              label: '调用方',
              value: (
                <span className="gateway-inline-facts">
                  {caller.name}
                  {caller.name !== caller.label ? <Tag variant="filled">{caller.label}</Tag> : null}
                </span>
              )
            },
            { label: '接入信息', value: caller.client },
            {
              label: '调用方类型',
              value: recordCodeValue(
                caller.label,
                trace.callerType ? callerTypeLabel(trace.callerType) : undefined
              )
            },
            { label: '调用方名称', value: trace.callerName?.trim() },
            { label: '调用运行时', value: trace.callerRuntime?.trim() },
            { label: '智能体名称', value: trace.agentName?.trim() },
            { label: '智能体 ID', value: trace.agentId?.trim(), copy: true },
            { label: '应用 ID', value: trace.applicationId?.trim(), copy: true },
            {
              label: '应用类型',
              value: trace.appKind?.trim() ? kindCodeLabel(trace.appKind) : undefined
            }
          ]}
        />
      </DetailSection>
      <DetailSection title="用户">
        <FieldGrid
          items={[
            { label: '用户', value: user.name },
            { label: '邮箱', value: trace.userEmail?.trim(), copy: true },
            { label: '用户 ID', value: trace.userId?.trim(), copy: true }
          ]}
        />
      </DetailSection>
      <DetailSection title="客户端">
        <FieldGrid
          items={[
            { label: '客户端名称', value: trace.clientLabel?.trim() },
            { label: '客户端 ID', value: trace.clientId?.trim(), copy: true },
            {
              label: '客户端类型',
              value: trace.clientKind?.trim() ? kindCodeLabel(trace.clientKind) : undefined
            },
            { label: '客户端应用', value: trace.clientApp?.trim() },
            { label: '客户端版本', value: trace.clientVersion?.trim() },
            {
              label: '识别方式',
              value: trace.clientDetection?.trim()
                ? clientDetectionLabel(trace.clientDetection)
                : undefined
            }
          ]}
        />
      </DetailSection>
    </div>
  );
}

function TraceModelRouteRecord({ trace }: { trace: GatewayRequestTrace }) {
  const route = trace.routeDecision ?? {};
  const attempts = resolveRoutingAttempts(route);
  const resolvedRoute = resolveTraceRouteEdge(route, attempts);
  const callVerification = resolveTraceRouteCallVerification(trace, attempts, resolvedRoute);
  const summary =
    resolvedRoute.ingressProtocol && resolvedRoute.upstreamProtocol && resolvedRoute.strategy
      ? protocolRouteSummary(
          resolvedRoute.ingressProtocol,
          resolvedRoute.upstreamProtocol,
          resolvedRoute.strategy
        )
      : null;
  const highlightGraph = buildTraceHighlightGraph(
    trace.modelCatalogId || trace.modelId || 'trace',
    resolvedRoute.ingressProtocol,
    resolvedRoute.upstreamProtocol,
    resolvedRoute.strategy
  );
  const showHighlightGraph = Boolean(
    resolvedRoute.ingressProtocol && resolvedRoute.upstreamProtocol
  );

  const runtime = recordFromSnapshot(trace.routeDecision);
  const gatewayRevision = stringSummary(runtime.gatewayRevision);
  const gatewayInstance = stringSummary(runtime.gatewayInstance);

  return (
    <div className="gateway-trace-record">
      <DetailSection title="模型">
        <FieldGrid
          items={[
            { label: '平台模型', value: trace.platformModel?.trim() },
            { label: '上游模型', value: trace.upstreamModel?.trim() },
            { label: '供应商', value: trace.provider?.trim() },
            { label: '模型名称', value: trace.modelName?.trim() },
            { label: '供应商 ID', value: trace.providerId?.trim(), copy: true },
            { label: '模型目录 ID', value: trace.modelCatalogId?.trim(), copy: true },
            { label: '模型 ID', value: trace.modelId?.trim(), copy: true },
            {
              label: '网关',
              value:
                gatewayRevision || gatewayInstance
                  ? [
                      gatewayRevision ? `版本 ${gatewayRevision}` : null,
                      gatewayInstance ? gatewayInstanceLabel(gatewayInstance) : null
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : '网关版本与实例未记录'
            }
          ]}
        />
      </DetailSection>
      <DetailSection title="路由决策">
        <div className="gateway-trace-route-decision">
          {hasMeaningfulSnapshot(trace.routeDecision) ? (
            <Space orientation="vertical" size={12} style={{ width: '100%' }}>
              {summary ? <Text>{summary}</Text> : null}
              {resolvedRoute.requestedProtocol ? (
                <Text type="secondary">
                  请求协议：
                  {normalizeProtocolRouteProtocol(resolvedRoute.requestedProtocol) ??
                    resolvedRoute.requestedProtocol}
                  {resolvedRoute.protocolMode
                    ? ` · 模式 ${protocolModeLabel(resolvedRoute.protocolMode)}`
                    : ''}
                </Text>
              ) : null}
              {showHighlightGraph ? (
                <ProtocolRouteGraphView
                  mode="highlight"
                  graph={highlightGraph}
                  providerName={trace.provider}
                  highlight={{
                    ingressProtocol: resolvedRoute.ingressProtocol ?? '',
                    upstreamProtocol: resolvedRoute.upstreamProtocol ?? '',
                    strategy: resolvedRoute.strategy
                  }}
                  verification={callVerification ? [callVerification] : null}
                  // Color the selected edge by call outcome; keep Trace timeline as the detail list.
                  verificationFocus={[]}
                />
              ) : null}
              {attempts.length > 0 ? (
                <Timeline
                  items={attempts.map((attempt, index) => ({
                    color: attemptOutcomeColor(attempt.outcome),
                    content: (
                      <Space orientation="vertical" size={0}>
                        <Text>
                          #{attempt.order ?? attempt.attempt ?? index + 1}{' '}
                          {attempt.phase ? `${routePhaseLabel(attempt.phase)} · ` : ''}
                          {attemptOutcomeLabel(attempt.outcome, attempt.phase)}
                        </Text>
                        <Text type="secondary">
                          {[
                            attempt.ingressProtocol
                              ? `入 ${normalizeProtocolRouteProtocol(attempt.ingressProtocol) ?? attempt.ingressProtocol}`
                              : null,
                            attempt.upstreamProtocol
                              ? `出 ${normalizeProtocolRouteProtocol(attempt.upstreamProtocol) ?? attempt.upstreamProtocol}`
                              : null,
                            attempt.strategy ? protocolRouteStrategyLabel(attempt.strategy) : null,
                            attempt.channel ? `通道 ${attempt.channel}` : null,
                            attempt.reason ? gatewayTraceReasonLabel(attempt.reason) : null
                          ]
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </Text>
                      </Space>
                    )
                  }))}
                />
              ) : null}
              <Collapse
                ghost
                items={[
                  {
                    key: 'raw-route-decision',
                    label: '原始路由决策',
                    children: <JsonPreview value={trace.routeDecision} />
                  }
                ]}
              />
            </Space>
          ) : (
            <Text type="secondary">这条请求没有记录路由决策。</Text>
          )}
        </div>
      </DetailSection>
    </div>
  );
}

function TraceUsageTimeRecord({ trace }: { trace: GatewayRequestTrace }) {
  const cache = resolveCacheTokenBuckets(trace);
  const cacheRecorded =
    trace.cachedTokens > 0 ||
    trace.explicitCacheCreate5mTokens > 0 ||
    trace.explicitCacheCreate1hTokens > 0 ||
    CACHE_TOKEN_SERIES.some((series) => cache[series.key] > 0);
  return (
    <div className="gateway-trace-record">
      <DetailSection
        title="Token"
        description={cacheRecorded ? undefined : '这条请求没有记录缓存命中和缓存写入的 Token。'}
      >
        <FieldGrid
          items={[
            { label: '输入 Token', value: traceTokenValue(trace, trace.promptTokens) },
            { label: '输出 Token', value: traceTokenValue(trace, trace.completionTokens) },
            { label: '合计 Token', value: traceTokenValue(trace, trace.totalTokens) },
            ...(cacheRecorded
              ? [
                  { label: '缓存 Token', value: formatTokenCount(trace.cachedTokens) },
                  ...CACHE_TOKEN_SERIES.map((series) => ({
                    key: series.key,
                    label: series.label,
                    value: formatTokenCount(cache[series.key])
                  })),
                  {
                    label: '显式缓存创建（5 分钟）',
                    value: formatTokenCount(trace.explicitCacheCreate5mTokens)
                  },
                  {
                    label: '显式缓存创建（1 小时）',
                    value: formatTokenCount(trace.explicitCacheCreate1hTokens)
                  }
                ]
              : [{ label: '缓存 Token', value: '未记录' }])
          ]}
        />
      </DetailSection>
      <DetailSection title="费用" description={trace.costCents ? undefined : `${NO_COST_RECORD}。`}>
        <FieldGrid
          items={[
            {
              label: '费用',
              value: trace.costCents
                ? formatTraceCost(trace.costCents, trace.costCurrency)
                : '未记录'
            },
            trace.costCents ? { label: '计费币种', value: trace.costCurrency } : null
          ]}
        />
      </DetailSection>
      <DetailSection title="时间">
        <FieldGrid
          items={[
            { label: '总耗时', value: formatTraceLatency(trace) },
            { label: '开始时间', value: formatDateTime(trace.createdAt) },
            {
              label: '完成时间',
              value: trace.completedAt ? formatDateTime(trace.completedAt) : '未完成或未记录'
            },
            { label: '最后更新', value: formatDateTime(trace.updatedAt) }
          ]}
        />
      </DetailSection>
    </div>
  );
}

function TraceIORecord({
  trace,
  request,
  response
}: {
  trace: GatewayRequestTrace;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
}) {
  const requestItems = hasMeaningfulSnapshot(trace.requestSnapshot)
    ? protocolRequestItems(request, trace)
    : [];
  const responseItems = hasMeaningfulSnapshot(trace.responseSnapshot)
    ? protocolResponseItems(response, trace)
    : [];
  return (
    <div className="gateway-trace-record">
      <p className="gateway-trace-note">网关只记录请求和响应的结构摘要，不保存正文。</p>
      <SnapshotSection
        title="输入摘要"
        empty="这条请求没有记录输入摘要。"
        items={requestItems}
        raw={trace.requestSnapshot}
      />
      <SnapshotSection
        title="输出摘要"
        empty="这条请求没有记录输出摘要。"
        items={responseItems}
        raw={trace.responseSnapshot}
      />
    </div>
  );
}

function SnapshotSection({
  title,
  empty,
  items,
  raw
}: {
  title: string;
  empty: string;
  items: Array<[string, string]>;
  raw: unknown;
}) {
  return (
    <DetailSection title={title}>
      {items.length > 0 ? (
        <FieldGrid items={items.map(([label, value]) => ({ label, value }))} />
      ) : (
        <Text type="secondary">{empty}</Text>
      )}
      {hasMeaningfulSnapshot(raw) ? <RawJson value={raw} /> : null}
    </DetailSection>
  );
}

function RawJson({ value, label = '原始 JSON' }: { value: unknown; label?: string }) {
  return (
    <Collapse
      ghost
      size="small"
      className="gateway-raw-json"
      items={[{ key: 'raw', label, children: <JsonPreview value={value} /> }]}
    />
  );
}

function TimeCell({
  trace,
  to,
  state
}: {
  trace: GatewayRequestTrace;
  to: string;
  state: unknown;
}) {
  return (
    <div className="gateway-request-cell">
      <Link
        to={to}
        state={state}
        className="gateway-request-open"
        title={`查看请求 · ${formatDateTime(trace.createdAt)}`}
      >
        {formatListTime(trace.createdAt)}
      </Link>
      <span className="gateway-request-secondary gateway-request-id" title={trace.requestId}>
        {shortId(trace.requestId)}
      </span>
    </div>
  );
}

function CallerCell({ trace, summary }: { trace: GatewayRequestTrace; summary: boolean }) {
  const caller = resolveCallerPresentation(trace);
  const secondary =
    caller.name !== caller.label
      ? caller.label
      : nonUnknown(trace.agentId) || (caller.client !== CLIENT_UNKNOWN ? caller.client : undefined);
  return (
    <div
      className="gateway-request-cell"
      title={summary ? [secondary, caller.client].filter(Boolean).join(' · ') : caller.client}
    >
      <span className="gateway-request-primary">{caller.name}</span>
      {!summary && secondary && <span className="gateway-request-secondary">{secondary}</span>}
    </div>
  );
}

function UserCell({ trace }: { trace: GatewayRequestTrace }) {
  const identity = userIdentity(trace);
  return (
    <div className="gateway-request-cell" title={identity.copyValue}>
      <span className={identity.synced ? 'gateway-request-primary' : 'gateway-request-secondary'}>
        {identity.name}
      </span>
    </div>
  );
}

function ModelCell({
  trace,
  to,
  state,
  mobile,
  summary
}: {
  summary: boolean;
  trace: GatewayRequestTrace;
  to: string;
  state: unknown;
  mobile: boolean;
}) {
  return (
    <div className="gateway-request-cell">
      <Link
        className="gateway-request-model"
        to={to}
        state={state}
        title={`查看请求 · ${trace.platformModel || trace.requestId}`}
      >
        {trace.platformModel || shortId(trace.requestId)}
      </Link>
      {mobile ? (
        <span className="gateway-request-secondary">{resolveCallerPresentation(trace).name}</span>
      ) : !summary && trace.provider ? (
        <span className="gateway-request-secondary">{trace.provider}</span>
      ) : null}
    </div>
  );
}

function StatusCell({
  trace,
  summary,
  onFailure
}: {
  trace: GatewayRequestTrace;
  summary: boolean;
  onFailure: () => void;
}) {
  const failed = trace.status === 'failed' || trace.statusCode >= 400;
  const latency = formatTraceLatency(trace);
  const color = traceStatusColor(trace);
  const status = (
    <Tag
      className="gateway-request-status-tag tenant-list-badge"
      color={color}
      data-tone={color === 'green' ? 'success' : color === 'red' ? 'error' : undefined}
      title={latency}
      variant="filled"
    >
      {traceStatusLabel(trace)}
      {!summary && failed && trace.statusCode ? ` ${trace.statusCode}` : ''}
    </Tag>
  );
  return (
    <span className="gateway-request-status">
      {failed ? (
        <Button
          type="text"
          inline
          onClick={onFailure}
          aria-label={`查看失败详情 ${trace.statusCode || ''}`}
        >
          {status}
        </Button>
      ) : (
        status
      )}
      {!summary && (
        <span className="gateway-request-secondary">
          {latency === '耗时未记录' ? '—' : latency}
        </span>
      )}
    </span>
  );
}

function TokenUsageCell({ trace }: { trace: GatewayRequestTrace }) {
  const total = traceTokenValue(trace, trace.totalTokens);
  if (total === '未返回') {
    return (
      <span className="gateway-request-secondary" title="上游未返回用量">
        —
      </span>
    );
  }
  const cacheCaption = formatCacheTokenCaption(resolveCacheTokenBuckets(trace), formatTokenCount);
  return (
    <span
      className="gateway-request-number"
      title={[
        `输入 ${formatTokenCount(trace.promptTokens)} · 输出 ${formatTokenCount(trace.completionTokens)}`,
        cacheCaption
      ]
        .filter(Boolean)
        .join('\n')}
    >
      {total}
    </span>
  );
}

function CostValue({
  costCents,
  currency
}: {
  costCents?: number;
  currency?: GatewayRequestTrace['costCurrency'];
}) {
  if (!costCents) {
    return (
      <span className="gateway-request-secondary" title={NO_COST_RECORD}>
        —
      </span>
    );
  }
  return <span className="gateway-request-number">{formatTraceCost(costCents, currency)}</span>;
}

type SpanCategory = 'request' | 'control' | 'model' | 'tool';

const SPAN_CATEGORY_LABEL: Record<SpanCategory, string> = {
  request: '请求',
  control: '网关处理',
  model: '模型调用',
  tool: '工具与技能'
};

function spanCategory(span: GatewayRequestTraceSpan): SpanCategory {
  switch (span.kind) {
    case 'llm':
      return 'model';
    case 'tool':
    case 'skill':
      return 'tool';
    case 'server':
    case 'agent_request':
      return 'request';
    default:
      return span.name === 'provider' ? 'model' : 'control';
  }
}

function SpanKind({ span }: { span: GatewayRequestTraceSpan }) {
  return (
    <span className="gateway-span-kind">
      <i className="gateway-span-swatch" data-category={spanCategory(span)} aria-hidden />
      {spanKindLabel(span)}
    </span>
  );
}

function SpanTags({ span }: { span: GatewayRequestTraceSpan }) {
  return (
    <>
      <Tag variant="filled">
        <SpanKind span={span} />
      </Tag>
      <Tag color={spanStatusTagColor(stageTone(span.status))} variant="filled">
        {stageStatusLabel(span.status)}
      </Tag>
    </>
  );
}

function SpanStatusIcon({ status }: { status: string }) {
  const tone = stageTone(status);
  const Icon = tone === 'ok' ? CircleCheck : tone === 'failed' ? CircleX : CircleDashed;
  return (
    <span className="gateway-waterfall-status" data-tone={tone} title={stageStatusLabel(status)}>
      <Icon size={14} aria-hidden />
      <span className="keeco-visually-hidden">{stageStatusLabel(status)}</span>
    </span>
  );
}

/** One aligned row per step: name and type on the left, its bar on the shared time axis. */
function SpanWaterfall({
  spans,
  selectedSpanId,
  onSelectSpan,
  onOpenSpan
}: {
  spans: GatewayRequestTraceSpan[];
  selectedSpanId?: string;
  onSelectSpan?: (spanId: string) => void;
  onOpenSpan?: (spanId: string) => void;
}) {
  const { rows, totalMs } = useMemo(() => buildSpanGantt(spans), [spans]);
  const [internalSelectedId, setInternalSelectedId] = useState<string>();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const tree = useRef<HTMLDivElement>(null);
  const visibleRows = useMemo(() => filterCollapsedRows(rows, collapsed), [rows, collapsed]);
  const ticks = useMemo(() => waterfallTicks(totalMs), [totalMs]);
  const expandable = rows.filter((row) => row.childCount > 0).map((row) => row.spanId);
  const categories = (['request', 'control', 'model', 'tool'] as const).filter((category) =>
    rows.some((row) => spanCategory(row.span) === category)
  );
  const anyFailed = rows.some((row) => stageTone(row.span.status) === 'failed');
  const known = (id?: string) => Boolean(id && rows.some((row) => row.spanId === id));
  const activeId = known(selectedSpanId)
    ? selectedSpanId
    : known(internalSelectedId)
      ? internalSelectedId
      : rows[0]?.spanId;
  const selected = rows.find((row) => row.spanId === activeId);

  if (rows.length === 0) {
    return <ContentState title="没有可显示的步骤" />;
  }

  const select = (spanId: string) => {
    if (onSelectSpan) onSelectSpan(spanId);
    else setInternalSelectedId(spanId);
  };
  const setOpen = (spanId: string, open: boolean) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (open) next.delete(spanId);
      else next.add(spanId);
      return next;
    });
  const moveTo = (index: number) => {
    const row = visibleRows[index];
    if (!row) return;
    select(row.spanId);
    tree.current?.querySelectorAll<HTMLElement>('[role="treeitem"]')[index]?.focus();
  };

  return (
    <div className="gateway-waterfall">
      <div className="gateway-waterfall-toolbar">
        <ul className="gateway-waterfall-legend" aria-label="步骤类型">
          {categories.map((category) => (
            <li key={category}>
              <i className="gateway-span-swatch" data-category={category} aria-hidden />
              {SPAN_CATEGORY_LABEL[category]}
            </li>
          ))}
          {anyFailed ? (
            <li>
              <i className="gateway-span-swatch" data-failed aria-hidden />
              失败
            </li>
          ) : null}
        </ul>
        {expandable.length > 0 ? (
          <span className="gateway-waterfall-actions">
            <Button type="text" size="small" onClick={() => setCollapsed(new Set())}>
              全部展开
            </Button>
            <Button type="text" size="small" onClick={() => setCollapsed(new Set(expandable))}>
              全部折叠
            </Button>
          </span>
        ) : null}
      </div>
      <div className="gateway-waterfall-layout">
        <div className="gateway-waterfall-chart">
          <div className="gateway-waterfall-head" aria-hidden>
            <span>步骤</span>
            <span className="gateway-waterfall-axis">
              {ticks.map((tick) => (
                <span
                  key={tick.ms}
                  data-align={tick.align}
                  style={{ insetInlineStart: `${tick.position * 100}%` }}
                >
                  {formatSpanDuration(tick.ms)}
                </span>
              ))}
            </span>
            <span>耗时</span>
          </div>
          <div className="gateway-waterfall-body">
            <div className="gateway-waterfall-gridlines" aria-hidden>
              <span />
              <span>
                {ticks.map((tick) => (
                  <i key={tick.ms} style={{ insetInlineStart: `${tick.position * 100}%` }} />
                ))}
              </span>
              <span />
            </div>
            <div
              ref={tree}
              role="tree"
              aria-label="执行链路步骤"
              className="gateway-waterfall-rows"
            >
              {visibleRows.map((row, index) => {
                const active = row.spanId === activeId;
                const open = row.childCount > 0 ? !collapsed.has(row.spanId) : undefined;
                const tone = stageTone(row.span.status);
                const left = Math.min(100, Math.max(0, (row.startMs / totalMs) * 100));
                const width = Math.min(100 - left, ((row.endMs - row.startMs) / totalMs) * 100);
                return (
                  <div
                    key={row.spanKey}
                    role="treeitem"
                    aria-level={row.depth + 1}
                    aria-selected={active}
                    aria-expanded={open}
                    tabIndex={active ? 0 : -1}
                    className="gateway-waterfall-row"
                    onClick={() => select(row.spanId)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      const key = event.key;
                      if (key === 'ArrowDown') moveTo(index + 1);
                      else if (key === 'ArrowUp') moveTo(index - 1);
                      else if (key === 'Home') moveTo(0);
                      else if (key === 'End') moveTo(visibleRows.length - 1);
                      else if (key === 'Enter' || key === ' ') select(row.spanId);
                      else if (key === 'ArrowRight' && open === false) setOpen(row.spanId, true);
                      else if (key === 'ArrowLeft' && open) setOpen(row.spanId, false);
                      else if (key === 'ArrowLeft' && row.span.parentSpanId) {
                        moveTo(
                          visibleRows.findIndex((item) => item.spanId === row.span.parentSpanId)
                        );
                      } else return;
                      event.preventDefault();
                    }}
                  >
                    <span
                      className="gateway-waterfall-name"
                      style={{ paddingInlineStart: `calc(var(--keeco-space-4) * ${row.depth})` }}
                    >
                      {open === undefined ? (
                        <span className="gateway-waterfall-toggle-spacer" aria-hidden />
                      ) : (
                        <IconButton
                          size="small"
                          tabIndex={-1}
                          className="gateway-waterfall-toggle"
                          data-open={open || undefined}
                          label={open ? '折叠下级步骤' : '展开下级步骤'}
                          icon={<ChevronRight size={14} aria-hidden />}
                          onClick={(event) => {
                            event.stopPropagation();
                            setOpen(row.spanId, !open);
                          }}
                        />
                      )}
                      <i
                        className="gateway-span-swatch"
                        data-category={spanCategory(row.span)}
                        aria-hidden
                      />
                      <span className="gateway-waterfall-label" title={spanDisplayName(row.span)}>
                        {spanDisplayName(row.span)}
                      </span>
                      <span className="gateway-waterfall-kind">{spanKindLabel(row.span)}</span>
                      <SpanStatusIcon status={row.span.status} />
                    </span>
                    <span className="gateway-waterfall-lane" aria-hidden>
                      <i
                        className="gateway-waterfall-bar"
                        data-category={spanCategory(row.span)}
                        data-failed={tone === 'failed' || undefined}
                        style={{ insetInlineStart: `${left}%`, width: `${width}%` }}
                      />
                    </span>
                    <span className="gateway-waterfall-duration">
                      {formatSpanDuration(row.durationMs)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
        {selected ? <SpanInspector row={selected} onOpenSpan={onOpenSpan} /> : null}
      </div>
    </div>
  );
}

function SpanInspector({
  row,
  onOpenSpan
}: {
  row: SpanGanttRow;
  onOpenSpan?: (spanId: string) => void;
}) {
  const span = row.span;
  return (
    <aside className="gateway-waterfall-inspector" aria-label="所选步骤">
      <DetailSummary
        title={spanDisplayName(span)}
        meta={<SpanTags span={span} />}
        subtitle={`请求开始后 ${formatSpanDuration(row.offsetMs)} 开始 · 耗时 ${formatSpanDuration(row.durationMs)}`}
        actions={
          onOpenSpan ? (
            <Button size="small" onClick={() => onOpenSpan(span.spanId)}>
              独立页打开
            </Button>
          ) : undefined
        }
      />
      <SpanFacts span={span} />
    </aside>
  );
}

const SPAN_IO_KEY = /request|response|input|output|argument|result/i;

function SpanFacts({ span, offsetMs }: { span: GatewayRequestTraceSpan; offsetMs?: number }) {
  const start = Date.parse(span.startedAt);
  const endedAt = span.endedAt ? Date.parse(span.endedAt) : Number.NaN;
  const end = Number.isFinite(endedAt)
    ? endedAt
    : Number.isFinite(start)
      ? start + Math.max(0, span.durationMs || 0)
      : Number.NaN;
  const attributes = Object.entries(span.attributes ?? {}).filter(
    ([key, value]) => hasMeaningfulSnapshot(value) && !SPAN_IO_KEY.test(key)
  );
  const io = <SpanIOPanel span={span} />;
  const hasIO =
    span.kind === 'llm'
      ? modelSpanHasDetails(span)
      : Object.entries(span.attributes ?? {}).some(
          ([key, value]) => SPAN_IO_KEY.test(key) && hasMeaningfulSnapshot(value)
        );
  return (
    <div className="gateway-span-facts">
      <DetailSection title="概览">
        <FieldGrid
          items={[
            { label: '耗时', value: formatSpanDuration(span.durationMs) },
            offsetMs !== undefined && {
              label: '开始于',
              value: `请求开始后 ${formatSpanDuration(offsetMs)}`
            },
            {
              label: '时间',
              wide: true,
              value: Number.isFinite(start)
                ? `${formatClock(start)} → ${Number.isFinite(end) ? formatClock(end) : '未结束'}`
                : null
            },
            span.totalTokens
              ? {
                  label: 'Token',
                  value: `${formatTokenCount(span.totalTokens)}（输入 ${formatTokenCount(span.promptTokens)} · 输出 ${formatTokenCount(span.completionTokens)}）`,
                  wide: true
                }
              : null,
            span.costCents
              ? { label: '费用', value: formatTraceCost(span.costCents, span.costCurrency) }
              : null,
            span.message ? { label: '消息', value: span.message, wide: true } : null,
            span.errorReason
              ? { label: '错误原因', value: gatewayTraceReasonLabel(span.errorReason) }
              : null,
            span.errorMessage
              ? {
                  label: '错误信息',
                  value: gatewayTraceMessage(span.errorMessage) ?? '请查看原始记录继续排查。',
                  wide: true
                }
              : null
          ]}
        />
      </DetailSection>
      <DetailSection title="标识">
        <FieldGrid
          columns={1}
          items={[
            { label: 'Span ID', value: span.spanId, copy: true },
            { label: '上级 Span ID', value: span.parentSpanId, copy: true },
            { label: 'Trace ID', value: span.traceId, copy: true }
          ]}
        />
      </DetailSection>
      {hasIO ? <DetailSection title="输入输出">{io}</DetailSection> : null}
      {attributes.length > 0 ? (
        <DetailSection title="属性">
          <FieldGrid
            items={attributes.map(([key, value]) => {
              const primitive =
                typeof value === 'string' ||
                typeof value === 'number' ||
                typeof value === 'boolean';
              return {
                key,
                label: key,
                value: primitive ? String(value) : <JsonPreview value={value} />,
                wide: !primitive
              };
            })}
          />
        </DetailSection>
      ) : null}
      <DetailSection title="原始记录">
        <RawJson value={span} label="查看 JSON" />
      </DetailSection>
    </div>
  );
}

function SpanIOPanel({ span }: { span: GatewayRequestTraceSpan }) {
  if (span.kind === 'llm' && modelSpanHasDetails(span)) return <ModelSpanDetails span={span} />;
  const interesting = Object.entries(span.attributes ?? {}).filter(
    ([key, value]) => SPAN_IO_KEY.test(key) && hasMeaningfulSnapshot(value)
  );
  return (
    <FieldGrid
      columns={1}
      items={interesting.map(([key, value]) => ({
        key,
        label: key,
        value:
          typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? (
            String(value)
          ) : (
            <JsonPreview value={value} />
          )
      }))}
    />
  );
}

function StageTimeline({ stages }: { stages: NonNullable<GatewayRequestTrace['stageEvents']> }) {
  const totalMs = stages.reduce((total, stage) => total + Math.max(stage.latencyMs || 0, 0), 0);

  return (
    <div className="gateway-trace-stage-timeline" aria-label="请求阶段时间线">
      <Timeline
        className="gateway-stage-timeline"
        items={stages.map((stage, index) => {
          const tone = stageTone(stage.status);
          const share =
            totalMs > 0
              ? Math.min(
                  100,
                  Math.max(1, Math.round((Math.max(stage.latencyMs || 0, 0) / totalMs) * 100))
                )
              : 0;
          return {
            key: `${stage.stage}-${stage.at}-${index}`,
            color: stageTimelineColor(tone),
            content: (
              <div className="gateway-stage-timeline-item">
                <Flex gap={8} wrap align="center">
                  <Text strong>{failureStageLabel(stage.stage)}</Text>
                  <Tag color={spanStatusTagColor(tone)} variant="filled">
                    {stageStatusLabel(stage.status)}
                  </Tag>
                  <Text type="secondary">{formatMillisecondsAsSeconds(stage.latencyMs)}</Text>
                </Flex>
                <Text type="secondary">{formatDateTime(stage.at)}</Text>
                {stage.message ? <Text type="secondary">{stage.message}</Text> : null}
                {share > 0 ? (
                  <div className="gateway-stage-timeline-rail" aria-hidden>
                    <i style={{ width: `${share}%` }} />
                  </div>
                ) : null}
              </div>
            )
          };
        })}
      />
      <Text type="secondary">累计 {formatMillisecondsAsSeconds(totalMs)}（历史阶段事件）</Text>
    </div>
  );
}

function modelSpanHasDetails(span: GatewayRequestTraceSpan) {
  const attributes = span.attributes ?? {};
  return (
    modelRequestItems(recordFromSnapshot(attributes.modelRequest)).length > 0 ||
    modelResponseItems(recordFromSnapshot(attributes.modelResponse)).length > 0
  );
}

function ModelSpanDetails({ span }: { span: GatewayRequestTraceSpan }) {
  const attributes = span.attributes ?? {};
  const requestItems = modelRequestItems(recordFromSnapshot(attributes.modelRequest));
  const responseItems = modelResponseItems(recordFromSnapshot(attributes.modelResponse));
  const field = ([label, value]: [string, string]) => ({ key: label, label, value });
  return (
    <FieldGrid
      items={[
        ...requestItems.map(([label, value]) => field([`请求 · ${label}`, value])),
        ...responseItems.map(([label, value]) => field([`响应 · ${label}`, value]))
      ]}
    />
  );
}

function JsonPreview({ value }: { value: unknown }) {
  const text = JSON.stringify(value ?? {}, null, 2);
  return (
    <div className="gateway-json-preview-shell">
      <Flex justify="space-between" align="center" className="gateway-json-preview-toolbar">
        <Text type="secondary">JSON</Text>
        <Text copyable={{ text }} type="secondary">
          复制
        </Text>
      </Flex>
      <pre className="gateway-json-preview">{text}</pre>
    </div>
  );
}

function mergeLLMPayloads(
  previous: GatewayLLMPayload[],
  incoming: GatewayLLMPayload[]
): GatewayLLMPayload[] {
  const byId = new Map<number, GatewayLLMPayload>();
  previous.forEach((payload) => byId.set(payload.id, payload));
  incoming.forEach((payload) => byId.set(payload.id, payload));
  return Array.from(byId.values()).sort((left, right) => left.id - right.id);
}

function decodeLLMPayload(payload: GatewayLLMPayload): {
  bytes?: Uint8Array;
  text?: string;
  formattedJSON?: string;
  lengthMismatch?: boolean;
  error?: string;
} {
  let bytes: Uint8Array;
  try {
    const binary = window.atob(payload.payloadBase64);
    bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : '未知解码错误' };
  }

  let text: string | undefined;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = undefined;
  }

  let formattedJSON: string | undefined;
  if (text !== undefined) {
    try {
      formattedJSON = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      formattedJSON = undefined;
    }
  }

  return {
    bytes,
    text,
    formattedJSON,
    lengthMismatch: bytes.byteLength !== payload.byteLength
  };
}

function downloadLLMPayload(requestId: string, payload: GatewayLLMPayload, bytes: Uint8Array) {
  const exactBuffer = new Uint8Array(bytes.byteLength);
  exactBuffer.set(bytes);
  const blob = new Blob([exactBuffer.buffer], {
    type: payload.mediaType || 'application/octet-stream'
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${requestId}-${payload.kind}-${payload.sequence}${payloadFileExtension(payload.mediaType)}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function payloadFileExtension(mediaType: string) {
  const normalized = mediaType.split(';', 1)[0]?.trim().toLowerCase();
  if (normalized === 'application/json') return '.json';
  if (normalized === 'text/event-stream') return '.sse';
  if (normalized?.startsWith('text/')) return '.txt';
  return '.bin';
}

function llmCaptureStatusLabel(status: GatewayLLMCaptureSummary['status']) {
  switch (status) {
    case 'complete':
      return '完整';
    case 'pending':
      return '采集中';
    case 'failed':
      return '不完整';
    default:
      return '未采集';
  }
}

function llmPayloadKindLabel(kind: GatewayLLMPayload['kind'] | string) {
  switch (kind) {
    case 'llm_request':
      return '请求';
    case 'llm_response':
      return '响应';
    default:
      return kind || '载荷';
  }
}

function isEventStreamMedia(mediaType?: string) {
  return (mediaType || '').toLowerCase().includes('text/event-stream');
}

function parseSSEFrames(text: string): Array<{ event?: string; id?: string; data: string }> {
  const frames: Array<{ event?: string; id?: string; data: string }> = [];
  for (const chunk of text.split(/\r?\n\r?\n/)) {
    const lines = chunk.split(/\r?\n/).filter((line) => line.length > 0);
    if (lines.length === 0) continue;
    let event: string | undefined;
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!event && !id && dataLines.length === 0) continue;
    frames.push({ event, id, data: dataLines.join('\n') });
  }
  return frames.slice(0, 40);
}

function llmCaptureStatusColor(status: GatewayLLMCaptureSummary['status']) {
  switch (status) {
    case 'complete':
      return 'success';
    case 'pending':
      return 'processing';
    case 'failed':
      return 'warning';
    default:
      return 'default';
  }
}

function buildSpanGantt(spans: GatewayRequestTraceSpan[]) {
  const flat: Array<{ span: GatewayRequestTraceSpan; depth: number }> = [];
  const walk = (nodes: SpanTreeNode[], depth: number) => {
    nodes.forEach((node) => {
      flat.push({ span: node.span, depth });
      if (node.children.length) walk(node.children, depth + 1);
    });
  };
  walk(buildSpanTree(spans), 0);

  const timed = flat.map(({ span, depth }) => {
    const start = Date.parse(span.startedAt);
    const endFromField = span.endedAt ? Date.parse(span.endedAt) : Number.NaN;
    const durationMs = Math.max(
      0,
      Number.isFinite(span.durationMs) ? span.durationMs : 0,
      Number.isFinite(endFromField) && Number.isFinite(start) ? endFromField - start : 0
    );
    const end = Number.isFinite(endFromField)
      ? endFromField
      : Number.isFinite(start)
        ? start + durationMs
        : Number.NaN;
    return { span, depth, start, end, durationMs: Math.max(durationMs, 1) };
  });

  const validStarts = timed.map((item) => item.start).filter((value) => Number.isFinite(value));
  const validEnds = timed.map((item) => item.end).filter((value) => Number.isFinite(value));
  const origin = validStarts.length ? Math.min(...validStarts) : 0;
  const horizon = validEnds.length ? Math.max(...validEnds) : origin + 1;
  const totalMs = Math.max(horizon - origin, 1);
  const childCountByParent = new Map<string, number>();
  timed.forEach((item) => {
    const parentId = item.span.parentSpanId;
    if (!parentId) return;
    childCountByParent.set(parentId, (childCountByParent.get(parentId) ?? 0) + 1);
  });

  const rows: SpanGanttRow[] = timed.map((item, index) => {
    const offsetMs = Number.isFinite(item.start) ? Math.max(0, item.start - origin) : 0;
    const endMs = Math.min(totalMs, offsetMs + item.durationMs);
    return {
      span: item.span,
      depth: item.depth,
      childCount: childCountByParent.get(item.span.spanId) ?? 0,
      offsetMs,
      durationMs: item.durationMs,
      startMs: offsetMs,
      endMs: Math.max(offsetMs + 1, endMs),
      spanId: item.span.spanId,
      spanKey: `${index}-${item.span.spanId}`
    };
  });

  return { rows, totalMs };
}

function filterCollapsedRows(rows: SpanGanttRow[], collapsed: ReadonlySet<string>) {
  const byId = new Map(rows.map((row) => [row.spanId, row]));
  return rows.filter((row) => {
    let parentId = row.span.parentSpanId;
    const seen = new Set<string>();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      if (collapsed.has(parentId)) return false;
      parentId = parent.span.parentSpanId;
    }
    return true;
  });
}

/** Round tick steps (1, 2, 2.5 or 5 × 10ⁿ) keep axis labels apart. */
function waterfallTicks(totalMs: number) {
  const target = Math.max(totalMs / 4, 1);
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const step =
    [1, 2, 2.5, 5, 10].map((factor) => factor * magnitude).find((value) => value >= target) ??
    10 * magnitude;
  const ticks: Array<{ ms: number; position: number; align: 'start' | 'center' | 'end' }> = [];
  for (let ms = 0; ms <= totalMs + 1e-6; ms += step) {
    const position = ms / totalMs;
    ticks.push({ ms, position, align: ms === 0 ? 'start' : position > 0.88 ? 'end' : 'center' });
  }
  return ticks;
}

function formatSpanDuration(ms: number) {
  const value = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toLocaleString(interfaceLocale(), {
    maximumFractionDigits: value < 10_000 ? 2 : 1
  })} s`;
}

function formatClock(epochMs: number) {
  return dayjs(epochMs).format('HH:mm:ss.SSS');
}

function formatListTime(value: string) {
  const time = dayjs(value);
  if (!time.isValid()) return value;
  return time.format(time.year() === dayjs().year() ? 'MM-DD HH:mm:ss' : 'YYYY-MM-DD HH:mm');
}

function formatTokenCount(value?: number | null) {
  const count = Number.isFinite(value) ? Math.max(0, Math.round(Number(value))) : 0;
  return count.toLocaleString(interfaceLocale());
}

function formatCompactTokenCount(value: number) {
  const count = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (count < 100_000) return formatTokenCount(count);
  return new Intl.NumberFormat(interfaceLocale(), {
    notation: 'compact',
    maximumFractionDigits: 1
  }).format(count);
}

// The gateway writes a zero amount when no price applied, so zero means "not recorded".
const NO_COST_RECORD = '网关没有记录这条请求的计费金额';

function stageTimelineColor(tone: string) {
  if (tone === 'ok') return 'green';
  if (tone === 'failed') return 'red';
  if (tone === 'warning') return 'orange';
  return 'blue';
}

function stageTone(status: string) {
  const normalized = status.toLowerCase();
  if (
    normalized === 'ok' ||
    normalized === 'succeeded' ||
    normalized === 'succeeded_degraded' ||
    normalized === 'success'
  ) {
    return 'ok';
  }
  if (normalized === 'failed' || normalized === 'blocked' || normalized === 'error')
    return 'failed';
  if (normalized === 'warning') return 'warning';
  return 'neutral';
}

function spanStatusTagColor(tone: string) {
  if (tone === 'ok') return 'success';
  if (tone === 'failed') return 'error';
  if (tone === 'warning') return 'warning';
  return 'default';
}

function formatDateTime(value: string) {
  return new Date(value).toLocaleString(interfaceLocale(), { hour12: false });
}

function recordFromSnapshot(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function resolveRoutingAttempts(route: GatewayRouteDecision): GatewayRoutingAttempt[] {
  const attempts = route.routingAttempts ?? route.attempts ?? [];
  return [...attempts].sort(
    (left, right) =>
      Number(left.order ?? left.attempt ?? 0) - Number(right.order ?? right.attempt ?? 0)
  );
}

function resolveTraceRouteEdge(
  route: GatewayRouteDecision,
  attempts: GatewayRoutingAttempt[]
): {
  ingressProtocol?: string;
  upstreamProtocol?: string;
  strategy?: string;
  requestedProtocol?: string;
  protocolMode?: string;
} {
  const directIngress = normalizeProtocolRouteProtocol(route.ingressProtocol);
  const directUpstream = normalizeProtocolRouteProtocol(route.upstreamProtocol);
  if (directIngress && directUpstream && route.strategy) {
    return {
      ingressProtocol: directIngress,
      upstreamProtocol: directUpstream,
      strategy: route.strategy,
      requestedProtocol: route.requestedProtocol,
      protocolMode: route.protocolMode
    };
  }
  const selected =
    [...attempts]
      .reverse()
      .find(
        (attempt) =>
          attempt.forwarded ||
          attempt.outcome === 'selected' ||
          attempt.outcome === 'succeeded' ||
          attempt.outcome === 'forwarded'
      ) ?? attempts[attempts.length - 1];
  const ingressProtocol =
    directIngress ??
    normalizeProtocolRouteProtocol(selected?.ingressProtocol ?? route.requestedProtocol);
  const upstreamProtocol =
    directUpstream ?? normalizeProtocolRouteProtocol(selected?.upstreamProtocol);
  const strategy =
    route.strategy ??
    selected?.strategy ??
    inferTraceRouteStrategy(
      ingressProtocol,
      upstreamProtocol,
      route.protocolMode ?? selected?.protocolMode
    );
  return {
    ingressProtocol,
    upstreamProtocol,
    strategy,
    requestedProtocol: route.requestedProtocol,
    protocolMode: route.protocolMode ?? selected?.protocolMode
  };
}

function inferTraceRouteStrategy(
  ingressProtocol?: string,
  upstreamProtocol?: string,
  protocolMode?: string
): string | undefined {
  if (protocolMode === 'native_passthrough' || protocolMode === 'native') return 'native';
  if (protocolMode === 'translated' || protocolMode === 'pass') return 'pass';
  if (ingressProtocol && upstreamProtocol) {
    return ingressProtocol === upstreamProtocol ? 'native' : 'pass';
  }
  return undefined;
}

/** Map the selected route edge to the actual call outcome for graph coloring. */
function resolveTraceRouteCallVerification(
  trace: GatewayRequestTrace,
  attempts: GatewayRoutingAttempt[],
  resolvedRoute: {
    ingressProtocol?: string;
    upstreamProtocol?: string;
    strategy?: string;
  }
): ProtocolRouteEdgeVerifyView | null {
  const ingress = normalizeProtocolRouteProtocol(resolvedRoute.ingressProtocol);
  const upstream = normalizeProtocolRouteProtocol(resolvedRoute.upstreamProtocol);
  if (!ingress || !upstream || !resolvedRoute.strategy) return null;

  const matchesRoute = (attempt: GatewayRoutingAttempt) => {
    const attemptIngress =
      normalizeProtocolRouteProtocol(attempt.ingressProtocol) ?? attempt.ingressProtocol;
    const attemptUpstream =
      normalizeProtocolRouteProtocol(attempt.upstreamProtocol) ?? attempt.upstreamProtocol;
    return (
      (!attemptIngress || attemptIngress === ingress) &&
      (!attemptUpstream || attemptUpstream === upstream)
    );
  };

  const channel =
    [...attempts]
      .reverse()
      .find((attempt) => attempt.phase === 'channel' && matchesRoute(attempt)) ??
    [...attempts].reverse().find((attempt) => attempt.phase === 'channel');

  if (channel) {
    if (channel.outcome === 'failed' || channel.outcome === 'rejected') {
      return {
        ingressProtocol: ingress,
        upstreamProtocol: upstream,
        strategy: resolvedRoute.strategy,
        status: 'failed',
        code: gatewayTraceReasonLabel(channel.reason || channel.outcome),
        message: channel.reason ? gatewayTraceReasonLabel(channel.reason) : '通道调用失败'
      };
    }
    if (
      channel.outcome === 'selected' ||
      channel.outcome === 'succeeded' ||
      channel.outcome === 'forwarded'
    ) {
      return {
        ingressProtocol: ingress,
        upstreamProtocol: upstream,
        strategy: resolvedRoute.strategy,
        status: 'ok',
        code: gatewayTraceReasonLabel(channel.reason || channel.outcome),
        message: '通道调用成功'
      };
    }
    if (channel.outcome === 'skipped' || channel.outcome === 'not_forwarded') {
      return {
        ingressProtocol: ingress,
        upstreamProtocol: upstream,
        strategy: resolvedRoute.strategy,
        status: 'failed',
        code: gatewayTraceReasonLabel(channel.reason || channel.outcome),
        message: '通道未转发'
      };
    }
  }

  if (trace.status === 'failed' || trace.status === 'cancelled') {
    return {
      ingressProtocol: ingress,
      upstreamProtocol: upstream,
      strategy: resolvedRoute.strategy,
      status: 'failed',
      code: gatewayTraceReasonLabel(trace.errorReason || trace.status),
      message: gatewayTraceMessage(trace.errorMessage) || '请求失败'
    };
  }
  if (trace.status === 'succeeded') {
    return {
      ingressProtocol: ingress,
      upstreamProtocol: upstream,
      strategy: resolvedRoute.strategy,
      status: 'ok',
      code: gatewayTraceReasonLabel('succeeded'),
      message: '请求成功'
    };
  }
  return null;
}

function routePhaseLabel(phase?: string) {
  switch (phase?.trim().toLowerCase()) {
    case 'edge':
      return '路由边';
    case 'channel':
      return '通道';
    default:
      return '路由阶段';
  }
}

function protocolModeLabel(mode?: string) {
  switch (mode?.trim().toLowerCase()) {
    case 'native':
    case 'native_passthrough':
      return '原生透传';
    case 'translated':
    case 'pass':
      return '协议转换';
    default:
      return '其他模式';
  }
}

function attemptOutcomeLabel(outcome?: string, phase?: string) {
  if (!outcome?.trim()) return '尝试';
  if (outcome === 'selected' || outcome === 'forwarded' || outcome === 'succeeded') {
    return phase === 'channel' ? '已调用' : '已选中';
  }
  if (outcome === 'failed') return '失败';
  if (outcome === 'rejected') return '未选中';
  if (outcome === 'skipped' || outcome === 'not_forwarded') return '未转发';
  return '其他结果';
}

function attemptOutcomeColor(outcome?: string): 'green' | 'red' | 'gray' {
  if (outcome === 'selected' || outcome === 'forwarded' || outcome === 'succeeded') return 'green';
  if (
    outcome === 'rejected' ||
    outcome === 'failed' ||
    outcome === 'skipped' ||
    outcome === 'not_forwarded'
  ) {
    return 'red';
  }
  return 'gray';
}

function kindCodeLabel(value: string) {
  switch (value.trim().toLowerCase()) {
    case 'agent':
      return '智能体';
    case 'coding_agent':
      return 'Coding Agent';
    case 'api_key':
      return 'API 密钥';
    case 'api_agent':
    case 'gateway_api':
      return 'API';
    case 'gateway':
      return '网关';
    case 'self_gateway':
      return '自助网关';
    case 'tl_agent':
    case 'aaas_runtime':
    case 'agent_runtime':
    case 'instance_gateway':
      return 'TL-Agent';
    case 'web':
      return '网页';
    case 'desktop':
      return '桌面端';
    case 'mobile':
      return '移动端';
    case 'cli':
      return '命令行';
    case 'unknown':
      return '未识别';
    default:
      return '其他类型';
  }
}

function recordCodeValue(label: string, code?: string | null) {
  const normalized = code?.trim();
  if (!normalized || normalized === label) return label;
  return (
    <Space size={4} wrap>
      <Text>{label}</Text>
      <Text type="secondary">{normalized}</Text>
    </Space>
  );
}

function modelRequestItems(request: Record<string, unknown>): Array<[string, string]> {
  return protocolRequestItems(request);
}

function modelResponseItems(response: Record<string, unknown>): Array<[string, string]> {
  return protocolResponseItems(response);
}

function protocolRequestItems(
  request: Record<string, unknown>,
  trace?: GatewayRequestTrace
): Array<[string, string]> {
  return compactSummaryItems([
    [
      '模型',
      stringSummary(snapshotField(request, 'platformModel', 'platform_model')) ||
        stringSummary(snapshotField(request, 'requestedModel', 'requested_model')) ||
        stringSummary(trace?.platformModel)
    ],
    [
      '上游',
      stringSummary(snapshotField(request, 'upstreamModel', 'upstream_model')) ||
        stringSummary(trace?.upstreamModel)
    ],
    ['供应商', stringSummary(snapshotField(request, 'provider')) || stringSummary(trace?.provider)],
    [
      '模式',
      booleanSummary(snapshotField(request, 'streaming'), '流式', '普通') ||
        (trace ? (trace.streaming ? '流式' : '普通') : undefined)
    ],
    ['操作', stringSummary(snapshotField(request, 'operation')) || stringSummary(trace?.operation)],
    ['消息', numberSummary(snapshotField(request, 'messageCount', 'message_count'))],
    ['工具', numberSummary(snapshotField(request, 'toolCount', 'tool_count'))],
    ['温度', numberSummary(snapshotField(request, 'temperature'))],
    ['top_p', numberSummary(snapshotField(request, 'topP', 'top_p'))],
    ['max_tokens', numberSummary(snapshotField(request, 'maxTokens', 'max_tokens'))]
  ]);
}

function protocolResponseItems(
  response: Record<string, unknown>,
  trace?: GatewayRequestTrace
): Array<[string, string]> {
  return compactSummaryItems([
    [
      '状态',
      numberSummary(snapshotField(response, 'statusCode', 'status_code')) ||
        (trace?.statusCode ? String(trace.statusCode) : undefined)
    ],
    ['结束', stringSummary(snapshotField(response, 'finishReason', 'finish_reason'))],
    [
      '首包',
      millisecondsSummary(snapshotField(response, 'firstChunkLatencyMs', 'first_chunk_latency_ms'))
    ],
    [
      '首字',
      millisecondsSummary(
        snapshotField(response, 'firstContentLatencyMs', 'first_content_latency_ms')
      )
    ],
    ['事件', numberSummary(snapshotField(response, 'streamEventCount', 'stream_event_count'))],
    [
      '推理事件',
      numberSummary(snapshotField(response, 'reasoningEventCount', 'reasoning_event_count'))
    ],
    [
      '可见事件',
      numberSummary(snapshotField(response, 'contentEventCount', 'content_event_count'))
    ],
    [
      '可见输出',
      booleanSummary(
        snapshotField(response, 'hasVisibleContent', 'has_visible_content'),
        '有',
        '无'
      )
    ]
  ]);
}

function snapshotField(record: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null && record[key] !== '') {
      return record[key];
    }
  }
  return undefined;
}

function compactSummaryItems(items: Array<[string, string | undefined]>): Array<[string, string]> {
  return items.filter((item): item is [string, string] => Boolean(item[1]));
}

function stringSummary(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > 36 ? `${text.slice(0, 36)}...` : text;
}

function numberSummary(value: unknown, suffix = '') {
  if (typeof value === 'number' && Number.isFinite(value)) return `${value}${suffix}`;
  if (typeof value === 'string' && value.trim() !== '') return `${value}${suffix}`;
  return undefined;
}

function millisecondsSummary(value: unknown) {
  const numeric = numericValue(value);
  return numeric === undefined ? undefined : formatMillisecondsAsSeconds(numeric);
}

function booleanSummary(value: unknown, truthy: string, falsy: string) {
  if (typeof value !== 'boolean') return undefined;
  return value ? truthy : falsy;
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function agentContextSummaryItems(
  trace: GatewayRequestTrace,
  request: Record<string, unknown>
): Array<[string, string]> {
  const rootAttributes =
    trace.spans?.find((span) => !span.parentSpanId)?.attributes ??
    trace.spans?.[0]?.attributes ??
    {};
  const nestedContext = recordFromSnapshot(rootAttributes.agentContext);
  const mode =
    snapshotField(request, 'agentMode', 'agent_mode') ??
    nestedContext.agentMode ??
    rootAttributes.mode;
  const plugins =
    snapshotField(request, 'pluginNames', 'plugin_names', 'plugins') ??
    nestedContext.pluginNames ??
    rootAttributes.plugins;
  const skills =
    snapshotField(request, 'skillNames', 'skill_names', 'skills') ??
    nestedContext.skillNames ??
    rootAttributes.skills;
  const tools =
    snapshotField(request, 'toolNames', 'tool_names', 'tools') ?? nestedContext.toolNames;
  return compactSummaryItems([
    ['模式', agentModeLabel(mode)],
    ['插件', stringListSummary(plugins)],
    ['技能', stringListSummary(skills)],
    ['声明工具', stringListSummary(tools)]
  ]);
}

function agentModeLabel(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  switch (value.trim().toLowerCase()) {
    case 'agent':
      return 'Agent 模式';
    case 'chat':
      return '对话模式';
    default:
      return '自定义模式';
  }
}

function stringListSummary(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const names = value
    .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    .map((item) => item.trim());
  if (names.length === 0) return undefined;
  const visible = names.slice(0, 5).join('、');
  return names.length > 5 ? `${visible} 等 ${names.length} 项` : visible;
}

function traceErrorPresentation(reason?: string, message?: string) {
  switch (reason?.toLowerCase()) {
    case 'provider_unavailable':
      return {
        title: '模型供应商暂时不可用',
        description: '请求未能从选定的模型供应商获得有效结果，请检查路由和供应商状态。'
      };
    case 'quota_exceeded':
      return { title: '可用配额不足', description: '该请求在配额预留阶段被拒绝。' };
    case 'rate_limited':
      return { title: '请求频率过高', description: '网关或模型供应商触发了限流保护。' };
    case 'no_authorized_route':
      return { title: '没有可用的授权路由', description: '当前用户和模型没有可执行的供应商出口。' };
    case 'invalid_request':
      return { title: '请求参数校验失败', description: '请求格式或参数不符合当前模型协议要求。' };
    case 'unauthenticated':
      return { title: '身份认证失败', description: '网关未能确认本次请求的有效身份。' };
    case 'forbidden':
      return { title: '请求未获授权', description: '当前身份无权调用该端点或模型。' };
    case 'timeout':
      return { title: '请求处理超时', description: '请求未能在限定时间内完成。' };
    case 'cancelled':
    case 'canceled':
      return { title: '请求已取消', description: '调用方在请求完成前中止了连接。' };
    default:
      return {
        title: reason ? gatewayTraceReasonLabel(reason) : '请求处理失败',
        description: gatewayTraceMessage(message) || '请结合失败阶段和 Trace Span 继续排查。'
      };
  }
}

function hasMeaningfulSnapshot(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function formatTraceLatency(trace: GatewayRequestTrace) {
  if (trace.latencyMs > 0) return formatMillisecondsAsSeconds(trace.latencyMs);
  if (!trace.completedAt) return '耗时未记录';
  const elapsedMs = new Date(trace.completedAt).getTime() - new Date(trace.createdAt).getTime();
  return elapsedMs > 0 ? formatMillisecondsAsSeconds(elapsedMs) : '耗时未记录';
}

function formatTraceCost(costCents: number, currency?: GatewayRequestTrace['costCurrency']) {
  if (currency === 'CNY' || currency === 'USD') {
    return formatCostByCurrency([{ currency, costCents }], costCents);
  }
  return `${costCents.toLocaleString(interfaceLocale())} 个最小货币单位（币种未记录）`;
}

function spanDisplayName(span: GatewayRequestTraceSpan) {
  const attributes = span.attributes ?? {};
  const toolName = typeof attributes.toolName === 'string' ? attributes.toolName.trim() : '';
  if (span.kind === 'tool' && toolName) return toolName;
  if (span.name === 'gateway.request' && span.kind === 'server') return '网关请求';
  if (span.name === 'model.inference') return '模型推理';
  if (span.kind === 'internal') {
    if (span.name === 'request_received') return '接收请求';
    if (span.name === 'provider') return '调用模型供应商';
    if (span.name === 'completed') return '完成';
    if (Object.hasOwn(failureStageNames, span.name)) return failureStageNames[span.name]!;
  }
  return span.name;
}

function traceStatusColor(trace: GatewayRequestTrace) {
  if (trace.status === 'failed' || trace.statusCode >= 400) return 'red';
  if (trace.status === 'truncated') return 'orange';
  if (trace.status === 'refused') return 'orange';
  if (trace.status === 'succeeded' || (trace.statusCode >= 200 && trace.statusCode < 300)) {
    return 'green';
  }
  if (trace.status === 'cancelled') return 'default';
  return 'processing';
}

function traceStatusLabel(trace: GatewayRequestTrace) {
  if (trace.status === 'failed' || trace.statusCode >= 400) return '失败';
  // Truncated output returns HTTP 200 but the provider cut the reply short, so
  // it must not be presented as a plain success.
  if (trace.status === 'truncated') return '输出被截断';
  if (trace.status === 'refused') return '请求被拒绝';
  if (trace.status === 'succeeded' || (trace.statusCode >= 200 && trace.statusCode < 300)) {
    return '成功';
  }
  if (trace.status === 'cancelled') return '已取消';
  return trace.status ? stageStatusLabel(trace.status) : '处理中';
}

/** Failed traces may deep-link to model config for remediation; success paths stay copy-only. */
export function failedTraceModelConfigPath(tenantId: string, trace: GatewayRequestTrace) {
  if (!tenantId.trim()) return undefined;
  const failed = trace.status === 'failed' || trace.statusCode >= 400;
  if (!failed) return undefined;
  const catalogId = trace.modelCatalogId?.trim();
  if (!catalogId) return undefined;
  return modelDetailPath(tenantId, catalogId);
}

function stageStatusLabel(status?: string) {
  const normalized = status?.toLowerCase();
  switch (normalized) {
    case 'ok':
    case 'succeeded':
    case 'succeeded_degraded':
    case 'success':
      return '成功';
    case 'failed':
    case 'error':
      return '失败';
    case 'blocked':
      return '阻断';
    case 'warning':
      return '告警';
    case 'running':
    case 'processing':
    case 'started':
    case 'pending':
      return '处理中';
    case 'queued':
      return '排队中';
    default:
      return '未知状态';
  }
}

function userIdentity(trace: GatewayRequestTrace) {
  const displayName = trace.userDisplayName?.trim();
  const email = trace.userEmail?.trim();
  const userId = trace.userId?.trim();
  const fallback = '账号信息未同步';
  return {
    synced: Boolean(displayName || email),
    name: displayName || email || fallback,
    secondary:
      email && email !== displayName ? email : userId ? `用户 ID ${shortId(userId)}` : fallback,
    copyValue: email || userId
  };
}

function TraceStatisticsSummary({
  totals,
  period,
  loading,
  failed,
  onRetry
}: {
  totals?: GatewayRequestTraceStatistics['totals'];
  period: string;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  const count = (value: number) => value.toLocaleString(interfaceLocale());
  const missing = failed ? (
    <span className="gateway-request-metric-failure">
      统计加载失败
      <Button type="link" size="small" onClick={onRetry}>
        重试
      </Button>
    </span>
  ) : (
    '暂无统计'
  );
  const ended = totals ? totals.succeededCount + totals.failedCount : 0;
  const successTone =
    !totals || ended === 0 || totals.successRate >= 0.99
      ? 'neutral'
      : totals.successRate >= 0.9
        ? 'warning'
        : 'error';

  return (
    <MetricGrid label="请求统计">
      <MetricCard
        label="请求数"
        icon={usageMetricIcons.requests}
        loading={loading}
        unavailable={!totals}
        value={totals ? count(totals.requestCount) : null}
        meta={totals ? period : missing}
      />
      <MetricCard
        label="成功率"
        icon={CircleCheck}
        tone={successTone}
        loading={loading}
        unavailable={!totals || ended === 0}
        value={totals ? `${(totals.successRate * 100).toFixed(1)}%` : null}
        meta={
          totals ? (
            <>
              成功 {count(totals.succeededCount)} · 失败 {count(totals.failedCount)}
              {totals.abnormalCount !== totals.failedCount &&
                ` · 异常 ${count(totals.abnormalCount)}`}
            </>
          ) : (
            missing
          )
        }
      />
      <MetricCard
        label="平均耗时"
        icon={Timer}
        loading={loading}
        unavailable={!totals || totals.avgLatencyMs <= 0}
        value={totals ? formatMillisecondsAsSeconds(totals.avgLatencyMs) : null}
        meta={
          !totals
            ? missing
            : totals.avgFirstChunkLatencyMs > 0
              ? `流式平均首包 ${formatMillisecondsAsSeconds(totals.avgFirstChunkLatencyMs)}`
              : '暂无流式首包记录'
        }
      />
    </MetricGrid>
  );
}

const traceTrendLabels = {
  requestCount: '请求数',
  succeededCount: '成功请求数',
  failedCount: '失败请求数'
};
type TraceTrendMetric = keyof typeof traceTrendLabels;

function TraceRequestTrend({
  items,
  interval,
  preset,
  applyRange,
  loading,
  failed,
  onRetry
}: {
  items?: GatewayRequestTraceTrendPoint[];
  interval: 'hour' | 'day';
  preset?: (typeof traceRangePresets)[number];
  applyRange: (range: [Dayjs, Dayjs]) => void;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  const [metric, setMetric] = useState<TraceTrendMetric>('requestCount');
  const label = traceTrendLabels[metric];
  const data = useMemo(
    () =>
      (items ?? []).map((point) => {
        const time = dayjs(point.bucket);
        const format = interval === 'hour' ? 'MM-DD HH:mm' : 'YYYY-MM-DD';
        return {
          x: time.format(interval === 'hour' ? 'HH:mm' : 'MM-DD'),
          y: point[metric],
          detail: [
            time.format(format),
            `请求数 ${formatTokenCount(point.requestCount)}`,
            `成功 ${formatTokenCount(point.succeededCount)} · 失败 ${formatTokenCount(point.failedCount)}`
          ].join('\n')
        };
      }),
    [items, interval, metric]
  );

  return (
    <PagePanel
      className="gateway-request-trend"
      title={
        <Dropdown
          trigger={['click']}
          menu={{
            items: Object.entries(traceTrendLabels).map(([key, label]) => ({ key, label })),
            selectedKeys: [metric],
            selectable: true,
            onClick: ({ key }) => setMetric(key as TraceTrendMetric)
          }}
        >
          <ManagementShellButton
            type="text"
            className="gateway-request-trend-picker"
            aria-haspopup="menu"
          >
            {preset?.label ?? '自定义时段'} · {label}
            <ChevronDown size={16} aria-hidden />
          </ManagementShellButton>
        </Dropdown>
      }
      extra={
        <div className="gateway-request-presets" role="group" aria-label="请求时间范围">
          {traceRangePresets.map((option) => (
            <ManagementRangePreset
              key={option.hours}
              active={option === preset}
              onClick={() => applyRange(option.value())}
            >
              {option.label}
            </ManagementRangePreset>
          ))}
        </div>
      }
    >
      {failed ? (
        <ContentState
          tone="error"
          title="统计数据加载失败"
          actions={<Button onClick={onRetry}>重试</Button>}
        />
      ) : loading ? (
        <ContentState busy title="正在加载统计" />
      ) : items?.some((point) => point.requestCount > 0) ? (
        <EnterpriseUsageTrend data={data} metric="requests" label={`${label}趋势`} />
      ) : (
        <ContentState title="当前筛选下暂无请求趋势" description="调整时间范围或筛选条件后再看。" />
      )}
    </PagePanel>
  );
}

function TraceStatusDonutChart({ items }: { items: GatewayRequestTraceStatusCount[] }) {
  const themeRevision = useThemeRevision();
  const chartItems = useMemo(() => items.filter((item) => item.count > 0), [items]);
  const option = useMemo<EChartsCoreOption>(() => {
    const palette = traceChartPalette();
    const statusColor = (status: string) => {
      const tone = stageTone(status);
      if (tone === 'ok') return palette.green;
      if (tone === 'failed') return palette.red;
      if (tone === 'warning') return palette.amber;
      return palette.blue;
    };
    return {
      aria: { enabled: true, label: { description: '请求状态分布环形图。' } },
      color: chartItems.map((item) => statusColor(item.status)),
      tooltip: {
        trigger: 'item',
        confine: true,
        formatter: (params: unknown) => {
          const item = params as { name?: string; value?: number; percent?: number };
          return `${item.name ?? ''}<br/>${Number(item.value ?? 0).toLocaleString(interfaceLocale())} 次（${Number(item.percent ?? 0).toFixed(1)}%）`;
        }
      },
      legend: {
        orient: 'vertical',
        right: 0,
        top: 'middle',
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { color: palette.muted, fontSize: 12 }
      },
      series: [
        {
          name: '状态',
          type: 'pie',
          radius: ['48%', '72%'],
          center: ['38%', '50%'],
          avoidLabelOverlap: true,
          itemStyle: { borderRadius: 4, borderColor: palette.surface, borderWidth: 2 },
          label: { show: false },
          data: chartItems.map((item) => ({
            name: stageStatusLabel(item.status),
            value: item.count
          }))
        }
      ]
    };
  }, [chartItems, themeRevision]);

  return <TraceEChartsCanvas ariaLabel="请求状态分布图" height={240} option={option} />;
}

const TraceEChartsCanvas = SharedChartCanvas;

function traceChartPalette() {
  const root = resolveThemeStyleRoot();
  const styles = getComputedStyle(root);
  const token = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() || fallback;
  return {
    blue: token('--keeco-color-primary', '#3264d6'),
    green: token('--keeco-color-success', '#52c41a'),
    amber: token('--keeco-color-warning', '#faad14'),
    red: token('--keeco-color-error', '#ff4d4f'),
    surface: token('--keeco-color-bg-container', 'white'),
    muted: token('--keeco-color-text-secondary', 'rgba(0, 0, 0, 0.45)')
  };
}

const callerTypeOptions = [
  { label: '全部调用方', value: 'all' },
  { label: 'KeeCo 原生智能体', value: 'platform' },
  { label: 'TL-Agent', value: 'tl_agent' },
  { label: 'Coding Agent', value: 'coding_agent' },
  { label: 'API', value: 'gateway_api' },
  { label: '自助网关', value: 'self_gateway' }
];

function callerTypeLabel(value?: string) {
  switch (normalizeCallerType(value)) {
    case 'platform':
      return 'KeeCo 原生智能体';
    case 'tl_agent':
      return 'TL-Agent';
    case 'coding_agent':
      return 'Coding Agent';
    case 'gateway_api':
      return 'API';
    case 'self_gateway':
      return '自助网关';
    default:
      return '归因数据异常';
  }
}

function normalizeCallerType(value?: string) {
  const normalized = nonUnknown(value)?.replaceAll('-', '_').toLowerCase();
  switch (normalized) {
    case 'tl_agent':
    case 'tlagent':
    case 'agent_runtime':
    case 'instance_gateway':
      return 'tl_agent';
    case 'coding_agent':
    case 'codingagent':
      return 'coding_agent';
    case 'api_agent':
    case 'api_key':
    case 'gateway':
    case 'gateway_api':
    case 'gatewayapi':
      return 'gateway_api';
    case 'self_gateway':
    case 'selfgateway':
      return 'self_gateway';
    default:
      return normalized;
  }
}

const CLIENT_UNKNOWN = '接入信息未记录';

function resolveCallerPresentation(trace: GatewayRequestTrace) {
  const callerType = inferCallerType(trace);
  const label = callerTypeLabel(callerType);
  const id = firstMeaningful(trace.agentId, trace.instanceId, trace.applicationId, trace.clientId);
  const name =
    callerType === 'tl_agent' ? firstMeaningful(trace.agentName, trace.callerName) || label : label;
  const clientApp = [clientApplicationLabel(trace.clientApp), trace.clientVersion?.trim()]
    .filter(Boolean)
    .join(' ');
  const client = uniquePresentationValues(
    callerType === 'self_gateway' ? undefined : trace.clientLabel,
    callerRuntimeLabel(trace.callerRuntime),
    clientApp,
    clientDetectionLabel(trace.clientDetection)
  )
    .filter(
      (value) => ![name, label].some((identity) => value.toLowerCase() === identity.toLowerCase())
    )
    .join(' · ');
  return { id, label, name, client: client || CLIENT_UNKNOWN };
}

function clientApplicationLabel(value?: string) {
  switch (nonUnknown(value)?.toLowerCase()) {
    case 'admin':
      return '管理端';
    case 'app':
    case 'employee':
      return '应用';
    case 'claude_code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'roo_code':
      return 'Roo Code';
    case 'openclaw':
      return 'OpenClaw';
    default:
      return nonUnknown(value);
  }
}

function callerRuntimeLabel(value?: string) {
  switch (nonUnknown(value)?.toLowerCase()) {
    case 'builtin_page':
      return '内置页面';
    case 'managed_sandbox':
      return '托管沙箱';
    case 'remote_runtime':
      return '远程运行时';
    case 'external_agent':
      return '外部智能体';
    default:
      return nonUnknown(value);
  }
}

function clientDetectionLabel(value?: string) {
  switch (nonUnknown(value)?.toLowerCase()) {
    case 'explicit_header':
    case 'header':
      return '显式标识';
    case 'user_agent':
      return 'User-Agent';
    case 'runtime_identity':
      return '运行时身份';
    default:
      return nonUnknown(value);
  }
}

function uniquePresentationValues(...values: Array<string | undefined>) {
  const seen = new Set<string>();
  return values.flatMap((value) => {
    const meaningful = nonUnknown(value);
    if (!meaningful) return [];
    const key = meaningful.toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);
    return [meaningful];
  });
}

function inferCallerType(trace: GatewayRequestTrace) {
  const explicit = normalizeCallerType(trace.callerType);
  if (explicit) return explicit;
  const kinds = [trace.appKind, trace.clientKind].map((value) => value?.trim().toLowerCase());
  if (kinds.includes('coding_agent') || trace.agentId === 'coding_agent') return 'coding_agent';
  if (
    kinds.includes('aaas_runtime') ||
    kinds.includes('agent_runtime') ||
    kinds.includes('instance_gateway') ||
    (trace.agentId && trace.agentId !== 'api_agent')
  ) {
    return 'tl_agent';
  }
  if (kinds.includes('self_gateway')) return 'self_gateway';
  if (kinds.some((value) => value === 'api_key' || value === 'gateway')) return 'gateway_api';
  return undefined;
}

function firstMeaningful(...values: Array<string | undefined>) {
  for (const value of values) {
    const normalized = nonUnknown(value);
    if (normalized) return normalized;
  }
  return undefined;
}

function nonUnknown(value?: string) {
  const normalized = value?.trim();
  if (!normalized || normalized.toLowerCase() === 'unknown') return undefined;
  return normalized;
}

function gatewayInstanceLabel(value?: string) {
  switch (value) {
    case 'gateway-a':
      return '网关 A';
    case 'gateway-b':
      return '网关 B';
    case 'api':
      return '控制面 API';
    case 'unknown':
      return '实例未知';
    default:
      return value ? '其他实例' : '实例未知';
  }
}

function spanKindLabel(span: GatewayRequestTraceSpan) {
  switch (span.kind) {
    case 'agent_request':
      return '智能体请求';
    case 'llm':
      return '模型';
    case 'tool':
      return '工具';
    case 'skill':
      return '技能';
    case 'quota':
      return '配额';
    case 'governance':
      return '治理';
    case 'model_resolution':
      return '模型解析';
    case 'server':
      return '请求';
    case 'internal':
      return span.name === 'provider' ? '模型调用' : '网关阶段';
    default:
      return span.kind ? '其他类型' : '网关';
  }
}

function buildSpanTree(spans: GatewayRequestTraceSpan[]) {
  const nodes = new Map<string, SpanTreeNode>();
  spans.forEach((span) => {
    nodes.set(span.spanId, { span, children: [] });
  });
  const roots: SpanTreeNode[] = [];
  spans.forEach((span) => {
    const node = nodes.get(span.spanId);
    if (!node) return;
    const parent = span.parentSpanId ? nodes.get(span.parentSpanId) : undefined;
    if (parent && parent !== node) {
      parent.children.push(node);
      return;
    }
    roots.push(node);
  });
  if (roots.length === 0 && spans.length > 0) {
    const first = nodes.get(spans[0].spanId);
    if (first) roots.push(first);
  }
  return roots;
}

function shortId(value: string) {
  if (value.length <= 16) return value;
  return `${value.slice(0, 8)}...${value.slice(-6)}`;
}
