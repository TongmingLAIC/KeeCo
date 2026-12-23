import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { EnterpriseResult } from './EnterpriseResult';
import { formatSharePercent } from './usage-share-percent';
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  CalendarDays,
  ChartColumn,
  ChevronRight,
  Database,
  Download,
  RotateCw,
  SquarePen
} from 'lucide-react';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { Button, ContentState, PickerPopover, Disclosure } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import { EnterpriseUsageTable } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/EnterpriseUsageTable';
import { ProPageContainer } from '@keeco/components/advanced';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { usageMetricIcons } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/analysisMetrics';
import {
  DetailSection,
  FieldGrid,
  type DetailField
} from '@keeco/components/advanced/DetailLayout';
import { ApiError } from '@keeco/shared/api';
import { formatTokens } from '@keeco/shared/domain';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import {
  rebaseAdminHref,
  tenantRoute,
  useAdminRouteQuery,
  withRouteQuery
} from '@keeco/shared/menu/consoleRoutes';
import { gatewayRequestTracesPath } from './gatewayRequestNavigation';
import { EnterpriseAnalysisDrawer } from './EnterpriseAnalysisDrawer';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { CostRangeFields } from './cost/CostRangeFields';
import { CostReportExport } from './cost/CostReportExport';
import { CostTrend, type CostMetric } from './cost/CostTrend';
import {
  chartCurrency,
  costTrendNote,
  countLabel,
  fetchCostReport,
  formatMoney,
  gapSentence,
  moneyLabel,
  periodOptions,
  rangeBounds,
  readCostRange,
  type CostGroup,
  type CostRange
} from './cost/costReport';
import './cost/CostGovernance.css';

const metrics = [
  { key: 'tokens', label: 'Token 用量' },
  { key: 'cost', label: '费用' },
  { key: 'requests', label: '请求数' }
];
const distributions = [
  { key: 'agent', label: '智能体分布' },
  { key: 'model', label: '模型用量' }
];

export default function UsagePage() {
  const { tid } = useAdminRouteQuery();
  return <TenantUsage key={tid} tenantId={tid} />;
}

function TenantUsage({ tenantId }: { tenantId: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { pathname } = location;
  const [params, setParams] = useSearchParams();
  const trendId = useId();
  const distributionId = useId();
  const range = readCostRange(params);
  const defaultRange = readCostRange(new URLSearchParams());
  const metric = (metrics.find((x) => x.key === params.get('metric'))?.key ??
    'tokens') as CostMetric;
  const distribution =
    distributions.find((x) => x.key === params.get('distribution'))?.key ?? 'agent';
  const detail =
    params.get('detail') === 'tokens' || params.get('detail') === 'missing'
      ? params.get('detail')
      : null;
  const [exporting, setExporting] = useState(false);
  const [receipt, setReceipt] = useState<{ format: string; range: CostRange }>();
  const query = useQuery({
    queryKey: ['usage', 'cost-governance', tenantId, range.start, range.end],
    enabled: Boolean(tenantId),
    retry: false,
    queryFn: ({ signal }) => fetchCostReport(tenantId, range, signal)
  });
  const denied = query.error instanceof ApiError && [401, 403].includes(query.error.status);
  const report = denied ? undefined : query.data;
  const summary = report?.summary;
  const unknown = report?.byAgent.find((x) => x.id === null)?.requests ?? 0;
  const update = (fields: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [key, value] of Object.entries(fields)) {
          if (value === null) next.delete(key);
          else next.set(key, value);
        }
        return next;
      },
      { replace: true }
    );
  const changeRange = (next: CostRange) => update({ ...next });
  const detailHref = (kind: 'tokens' | 'missing') =>
    withRouteQuery(pathname + location.search, { detail: kind });
  const closeDetail = () => {
    if (location.state?.usageDetail === detail) navigate(-1);
    else update({ detail: null });
  };
  const retry = (
    <Button loading={query.isFetching} onClick={() => void query.refetch()}>
      重试
    </Button>
  );
  const cached = Boolean(report && query.error);
  const stamp = report && new Date(report.generatedAt).toLocaleString('zh-CN', { hour12: false });
  const refresh = (
    <Button
      type={detail === 'missing' ? 'primary' : 'text'}
      aria-label={detail === 'missing' ? '刷新数据' : '刷新'}
      icon={detail === 'missing' ? undefined : <RotateCw size={14} aria-hidden />}
      disabled={!tenantId}
      loading={query.isFetching}
      onClick={() => void query.refetch()}
    >
      {detail === 'missing' ? '刷新数据' : null}
    </Button>
  );
  const exportButton = (
    <Button
      type="primary"
      icon={<Download size={14} aria-hidden />}
      disabled={!report}
      onClick={() => setExporting(true)}
    >
      导出
    </Button>
  );
  const stale = cached && (
    <StatusNotice as="div" tone="error" role="alert" className="keeco-cost-feedback">
      <span>刷新失败，仍显示 {stamp} 读取的结果。</span>
      <Button type="link" loading={query.isFetching} onClick={() => void query.refetch()}>
        重试
      </Button>
    </StatusNotice>
  );
  const mainCurrency = chartCurrency(summary ?? null);
  const mainCost = summary?.costs.find((item) => item.currency === mainCurrency);
  const otherCosts = summary?.costs.filter((item) => item !== mainCost) ?? [];
  const costDetails = [
    ...otherCosts.map((item) => '另有 ' + formatMoney(item.currency, item.amount)),
    summary?.directBilling ? '提供方直接结算 ' + summary.directBilling + ' 条' : '',
    otherCosts.length ? '各币种分别汇总' : ''
  ].filter(Boolean);
  const note =
    metric === 'cost' ? costTrendNote(summary ?? null, chartCurrency(summary ?? null)) : '';
  const tracesHref = (filters: { agentId?: string; model?: string } = {}) =>
    rebaseAdminHref(
      gatewayRequestTracesPath(tenantId, { ...rangeBounds(range), ...filters }),
      pathname
    );
  const incomplete =
    summary &&
    (summary.missingCost > 0 ||
      summary.missingTokens > 0 ||
      (summary.missingRate ?? 0) > 0 ||
      unknown > 0);
  const rows = distribution === 'agent' ? report?.byAgent : report?.byModel;
  const model = distribution === 'model' ? params.get('model') : null;
  const mobile = useMobileForm();
  const metricDetails = (items: string[]) =>
    mobile
      ? items.map((item) => (
          <span className="keeco-usage-breakdown" key={item}>
            {item}
          </span>
        ))
      : items.join(' · ');
  const distributionRef = useRef<HTMLDivElement>(null);
  const locatingModel = Boolean(model && summary && !detail);
  useEffect(() => {
    if (locatingModel) distributionRef.current?.scrollIntoView?.({ block: 'center' });
  }, [locatingModel, model]);

  if (detail === 'missing' && summary) {
    return (
      <ProPageContainer surface="admin">
        <div className="keeco-cost-page">
          <MissingDetail
            range={range}
            summary={summary}
            unattributed={unknown}
            stamp={stamp ?? ''}
            ratesHref={rebaseAdminHref(tenantRoute(tenantId, 'exchange-rates'), pathname)}
            refresh={refresh}
            onBack={closeDetail}
          />
          {stale}
        </div>
      </ProPageContainer>
    );
  }

  if (receipt && report && !detail)
    return (
      <ProPageContainer surface="admin">
        <EnterpriseResult
          success
          title="用量文件已生成"
          description="已开始下载。请在浏览器下载列表中查看文件。"
          actions={
            <Button type="primary" onClick={() => setReceipt(undefined)}>
              完成
            </Button>
          }
        >
          <FieldGrid
            columns={1}
            items={[
              { label: '格式', value: receipt.format },
              { label: '日期范围', value: receipt.range.start + ' — ' + receipt.range.end }
            ]}
          />
        </EnterpriseResult>
      </ProPageContainer>
    );
  const rangeFields = tenantId && (
    <CostRangeFields inline range={range} billing={report?.billingPeriod} onChange={changeRange} />
  );
  const separateToolbar = mobile || !summary;
  return (
    <ProPageContainer surface="admin">
      <div className="keeco-cost-page keeco-usage-page">
        <PageHeader
          title="用量分析"
          description="按日期查看本企业的请求、Token 与费用，并按智能体或模型拆分。"
          actions={
            separateToolbar && (
              <>
                {refresh}
                {!summary && exportButton}
              </>
            )
          }
        />
        {separateToolbar && rangeFields && <ListToolbar>{rangeFields}</ListToolbar>}
        {stale}
        {!tenantId ? (
          <PagePanel>
            <ContentState
              tone="warning"
              title="尚未选择企业"
              description="在顶部切换到一个企业后查看其用量。"
            />
          </PagePanel>
        ) : !report ? (
          <PagePanel>
            {query.error ? (
              <ContentState
                tone={denied ? 'warning' : 'error'}
                title={denied ? '无权查看企业用量' : '用量读取失败'}
                description={denied ? '当前账号没有本企业的用量查看权限。' : query.error.message}
                actions={!denied && retry}
              />
            ) : (
              <ContentState busy title="正在读取用量" />
            )}
          </PagePanel>
        ) : !summary ? (
          <PagePanel>
            <ContentState
              title="此日期范围暂无调用记录"
              description="调整日期范围，或在成员调用模型后再查看。"
              actions={
                (defaultRange.start !== range.start || defaultRange.end !== range.end) && (
                  <Button onClick={() => changeRange(defaultRange)}>查看最近 7 天</Button>
                )
              }
            />
          </PagePanel>
        ) : (
          <>
            <MetricGrid label="用量概况">
              <MetricCard
                label={
                  <>
                    Token 用量
                    {mobile && summary.tokens !== null && summary.missingTokens > 0 && (
                      <span className="keeco-usage-partial">部分</span>
                    )}
                  </>
                }
                icon={usageMetricIcons.tokens}
                unavailable={summary.tokens === null}
                value={
                  summary.tokens === null ? undefined : (
                    <span title={countLabel(summary.tokens)}>{formatTokens(summary.tokens)}</span>
                  )
                }
                meta={metricDetails([
                  '输入 ' + countLabel(summary.input),
                  '输出 ' +
                    countLabel(summary.output) +
                    (!mobile && summary.missingTokens ? '（部分）' : '')
                ])}
                to={detailHref('tokens')}
              />
              <MetricCard
                label={
                  <>
                    费用
                    {mobile && mainCost && summary.missingCost > 0 && (
                      <span className="keeco-usage-partial">部分计价</span>
                    )}
                  </>
                }
                icon={usageMetricIcons.cost}
                unavailable={!mainCost && moneyLabel(summary) === '未返回'}
                value={
                  mainCost
                    ? formatMoney(mainCost.currency, mainCost.amount) +
                      (!mobile && summary.missingCost ? '（部分）' : '')
                    : moneyLabel(summary)
                }
                meta={
                  costDetails.length
                    ? metricDetails(costDetails)
                    : mainCost
                      ? mainCost.currency + ' 合计'
                      : '费用未返回'
                }
              />
              <MetricCard
                label="请求数"
                icon={usageMetricIcons.requests}
                tone="primary"
                value={countLabel(summary.requests)}
                unit="次"
                meta={
                  '成功 ' +
                  countLabel(summary.success) +
                  ' · 失败 ' +
                  countLabel(summary.failure) +
                  ((summary.attempts ?? summary.requests) !== summary.requests
                    ? ` · 调用 ${countLabel(summary.attempts!)} 次`
                    : '')
                }
                to={tracesHref()}
              />
            </MetricGrid>
            {incomplete && (
              <StatusNotice as="div" tone="warning" role="status" className="keeco-cost-feedback">
                <span>
                  <strong>当前统计尚不完整：</strong>
                  {gapSentence(summary, unknown)}
                </span>
                <Link
                  className="keeco-cost-link"
                  to={detailHref('missing')}
                  state={{ usageDetail: 'missing' }}
                >
                  查看明细
                  <ChevronRight size={14} aria-hidden />
                </Link>
              </StatusNotice>
            )}
            <CostTrend
              id={trendId}
              report={report}
              range={range}
              metric={metric}
              onDay={(date) => changeRange({ period: 'day', start: date, end: date })}
              note={note}
              extra={
                <>
                  {!separateToolbar && (
                    <PickerPopover
                      trigger="click"
                      placement="bottomRight"
                      overlaySize="standard"
                      content={<div className="keeco-cost-picker">{rangeFields}</div>}
                    >
                      <Button
                        type="text"
                        aria-haspopup="dialog"
                        icon={<CalendarDays size={16} aria-hidden />}
                        title={range.start + ' — ' + range.end}
                      >
                        {range.period === 'custom'
                          ? range.start + ' — ' + range.end
                          : periodOptions.find((item) => item.value === range.period)?.label}
                      </Button>
                    </PickerPopover>
                  )}
                  {!incomplete && (
                    <Link
                      className="keeco-cost-gap-link"
                      to={detailHref('missing')}
                      state={{ usageDetail: 'missing' }}
                    >
                      统计缺口
                    </Link>
                  )}
                  <div className="keeco-cost-chart-actions keeco-toolbar-options">
                    <ViewTabs
                      id={trendId}
                      panelId={trendId}
                      appearance="pills"
                      label="趋势指标"
                      value={metric}
                      items={metrics}
                      onChange={(key) => update({ metric: key })}
                    />
                    {!separateToolbar && refresh}
                    {exportButton}
                  </div>
                </>
              }
            />
            <PagePanel
              className="keeco-usage-distribution"
              title={distribution === 'agent' ? '智能体分布' : '模型用量'}
              flush
              extra={
                <>
                  {model && (
                    <Button type="link" onClick={() => update({ model: null })}>
                      查看全部模型
                    </Button>
                  )}
                  <div ref={distributionRef} className="keeco-toolbar-options">
                    <ViewTabs
                      id={distributionId}
                      panelId={distributionId}
                      appearance="pills"
                      label="用量分布"
                      value={distribution}
                      items={distributions}
                      onChange={(key) => update({ distribution: key, model: null })}
                    />
                  </div>
                </>
              }
            >
              <div
                role="tabpanel"
                id={distributionId}
                aria-labelledby={distributionId + '-' + distribution + '-tab'}
              >
                <EnterpriseUsageTable
                  object={distribution === 'agent' ? '智能体' : '模型'}
                  action="查看请求"
                  countLabel="请求数"
                  empty={
                    distribution === 'agent'
                      ? '此日期范围暂无智能体记录'
                      : model
                        ? '此日期范围暂无该模型的记录'
                        : '此日期范围暂无模型记录'
                  }
                  rows={(rows ?? [])
                    .filter((row) => !model || row.id === model)
                    .map((row) => ({
                      id: row.id,
                      name:
                        row.label ??
                        row.id ??
                        (distribution === 'agent' ? '未归因智能体' : '未记录模型'),
                      count: countLabel(row.requests),
                      tokens:
                        countLabel(row.tokens) +
                        (row.missingTokens && row.tokens !== null ? '（部分）' : ''),
                      tokenDetail: `输入 ${countLabel(row.input)} · 输出 ${countLabel(row.output)}`,
                      cost: moneyLabel(row),
                      href: row.id
                        ? tracesHref(
                            distribution === 'agent' ? { agentId: row.id } : { model: row.id }
                          )
                        : undefined
                    }))}
                />
              </div>
            </PagePanel>
          </>
        )}
        {detail === 'tokens' && summary && (
          <TokenDetail
            range={range}
            summary={summary}
            refresh={refresh}
            tracesHref={tracesHref()}
            onBack={closeDetail}
          />
        )}
        {exporting && report && (
          <CostReportExport
            tenantId={tenantId}
            initialRange={range}
            billing={report.billingPeriod}
            onGenerated={(value) => {
              setExporting(false);
              setReceipt(value);
            }}
            onClose={() => setExporting(false)}
          />
        )}
      </div>
    </ProPageContainer>
  );
}

function TokenDetail({
  range,
  summary,
  refresh,
  tracesHref,
  onBack
}: {
  range: CostRange;
  summary: CostGroup;
  refresh: ReactNode;
  tracesHref: string;
  onBack: () => void;
}) {
  const { tokens, input, output } = summary;
  const inputPercent =
    tokens !== null &&
    tokens > 0 &&
    !summary.missingTokens &&
    input !== null &&
    input >= 0 &&
    output !== null &&
    output >= 0 &&
    input + output === tokens
      ? (input / tokens) * 100
      : null;
  const parts = [
    { label: '输入 Token', count: input, percent: inputPercent },
    {
      label: '输出 Token',
      count: output,
      percent: inputPercent === null ? null : 100 - inputPercent
    }
  ];
  const cache = [
    { label: '隐式缓存命中', count: summary.implicitRead, icon: Database },
    { label: '显式缓存读取', count: summary.explicitRead, icon: Download },
    { label: '显式缓存创建', count: summary.cacheWrite, icon: SquarePen }
  ];
  const compact = (value: number | null) =>
    value === null
      ? '未返回'
      : value.toLocaleString('zh-CN', {
          notation: 'compact',
          maximumFractionDigits: 2,
          useGrouping: true
        });
  return (
    <EnterpriseAnalysisDrawer
      title="Token 构成"
      icon={<ChartColumn size={20} aria-hidden />}
      date={range.start + ' — ' + range.end}
      extra={refresh}
      onClose={onBack}
      footer={
        <div className="enterprise-analysis-footer keeco-token-actions">
          <Button type="text" onClick={onBack}>
            返回用量分析
          </Button>
          <ManagementRouteButton type="primary" to={tracesHref}>
            查看模型请求
          </ManagementRouteButton>
        </div>
      }
    >
      <div className="keeco-token-detail">
        <section className="keeco-token-graph" aria-label="Token 用量">
          <div className="keeco-token-total">
            <svg viewBox="0 0 200 200" fill="none" strokeWidth="21" aria-hidden>
              <circle
                cx="100"
                cy="100"
                r="89.5"
                stroke={
                  inputPercent === null
                    ? 'var(--keeco-color-border)'
                    : 'var(--keeco-color-success-on-soft)'
                }
              />
              {inputPercent !== null && (
                <circle
                  cx="100"
                  cy="100"
                  r="89.5"
                  transform="rotate(-90 100 100)"
                  pathLength="100"
                  stroke="var(--keeco-color-primary)"
                  strokeDasharray={`${inputPercent} 100`}
                />
              )}
              {inputPercent !== null && inputPercent > 0 && inputPercent < 100 && (
                <g stroke="var(--keeco-color-bg-container)" strokeWidth="2">
                  <path d="M100 0v21" />
                  <path d="M100 0v21" transform={`rotate(${inputPercent * 3.6} 100 100)`} />
                </g>
              )}
            </svg>
            <span>总 Token{summary.missingTokens > 0 && tokens !== null && '（部分）'}</span>
            <strong title={countLabel(tokens)}>{compact(tokens)}</strong>
          </div>
          <dl className="keeco-token-parts">
            {parts.map(({ label, count, percent }) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  <strong title={countLabel(count)}>{compact(count)}</strong>
                  {percent !== null && <span>{formatSharePercent(percent)}</span>}
                </dd>
              </div>
            ))}
          </dl>
        </section>
        <DetailSection
          title="缓存明细"
          description="缓存为独立细项，不将这些数字再次加到总 Tokens。"
        >
          <dl className="keeco-token-cache">
            {cache.map(({ label, count, icon: Icon }) => (
              <div key={label}>
                <dt>
                  <Icon size={16} aria-hidden />
                  {label}
                </dt>
                <dd title={countLabel(count)}>{compact(count)}</dd>
              </div>
            ))}
          </dl>
        </DetailSection>
        <Disclosure className="enterprise-detail-facts">
          <Disclosure.Summary>精确用量与费用</Disclosure.Summary>
          <FieldGrid
            columns={1}
            items={[
              { label: '总 Token', value: countLabel(tokens) },
              ...[...parts, ...cache].map(({ label, count }) => ({
                label,
                value: countLabel(count)
              })),
              { label: '费用', value: moneyLabel(summary) },
              summary.directBilling > 0 && {
                label: '提供方直接结算',
                value: countLabel(summary.directBilling) + ' 次调用'
              }
            ]}
          />
          {(summary.missingTokens > 0 || summary.missingCost > 0 || !!summary.missingRate) && (
            <p className="keeco-cost-caption">{gapSentence(summary, 0)}</p>
          )}
        </Disclosure>
      </div>
    </EnterpriseAnalysisDrawer>
  );
}

function MissingDetail({
  range,
  summary,
  unattributed,
  stamp,
  ratesHref,
  refresh,
  onBack
}: {
  range: CostRange;
  summary: CostGroup;
  unattributed: number;
  stamp: string;
  ratesHref: string;
  refresh: ReactNode;
  onBack: () => void;
}) {
  const enterprise = useContext(ManagementToolbarContext)?.name;
  const period = periodOptions.find((item) => item.value === range.period)?.label ?? range.period;
  const hasGaps = Boolean(
    summary.missingTokens || summary.missingCost || summary.missingRate || unattributed
  );
  const currencies = summary.costs.map((item) => item.currency).join('、') || '未返回';
  const items: DetailField[] = [
    {
      label: '已知 Token',
      value: countLabel(summary.tokens) + (summary.missingTokens ? '（部分）' : '')
    },
    { label: '已知费用', value: moneyLabel(summary) }
  ];
  if (summary.missingCost)
    items.push({ label: '缺少费用', value: summary.missingCost + ' 次调用' });
  if (summary.missingTokens)
    items.push({ label: '缺少 Token', value: summary.missingTokens + ' 次调用' });
  if (summary.missingRate)
    items.push({
      label: '缺少汇率',
      value:
        summary.missingRate +
        ' 次调用' +
        (summary.missingRateCurrencies?.length
          ? ' · ' + summary.missingRateCurrencies.join('、')
          : '')
    });
  items.push({ label: '未归因智能体', value: unattributed + ' 条请求' });
  if (summary.missingRate)
    items.push({
      label: '外币折算',
      value: (
        <Link className="keeco-cost-inline-link" to={ratesHref}>
          查看汇率
          <ChevronRight size={16} aria-hidden />
        </Link>
      )
    });
  return (
    <div className="enterprise-detail-grid">
      <PagePanel className="keeco-cost-detail enterprise-detail-facts">
        <EnterpriseDetailHeader
          icon={ChartColumn}
          title="统计缺口"
          description={
            <>
              {enterprise && enterprise + ' · '}
              {range.start + ' — ' + range.end} · <span>Tokens；费用按原币种</span>
            </>
          }
        />
        <FieldGrid columns={1} items={items} />
        <StatusNotice
          as="p"
          tone={hasGaps ? 'warning' : 'success'}
          role="status"
          className="keeco-cost-feedback"
        >
          {!hasGaps
            ? '当前范围内未发现统计缺口。'
            : unattributed
              ? '未归因请求计入企业总量，不分配给其他智能体。'
              : gapSentence(summary, unattributed)}
        </StatusNotice>
        <footer className="enterprise-detail-actions">
          <EnterpriseDetailBack onBack={onBack} />
          {refresh}
        </footer>
      </PagePanel>
      <PagePanel title="相关信息" className="enterprise-detail-facts">
        <FieldGrid
          columns={1}
          items={[
            { label: '周期', value: period },
            { label: '币种', value: currencies },
            { label: '本次读取', value: stamp }
          ]}
        />
      </PagePanel>
    </div>
  );
}
