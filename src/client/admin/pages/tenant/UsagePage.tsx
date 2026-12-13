import { useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Activity, ChevronRight, Coins, Download, Hash, RotateCw } from 'lucide-react';
import { Button, ContentState, InlineTabs } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { DataTable } from '@keeco/components';
import { ProPageContainer } from '@keeco/components/advanced';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import {
  DetailSection,
  FieldGrid,
  type DetailField
} from '@keeco/components/advanced/DetailLayout';
import { ApiError } from '@keeco/shared/api';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery, withRouteQuery } from '../../routing';
import { gatewayRequestTracesPath } from './gatewayRequestNavigation';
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
      icon={<RotateCw size={14} aria-hidden />}
      disabled={!tenantId}
      loading={query.isFetching}
      onClick={() => void query.refetch()}
    >
      刷新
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

  if (detail && summary) {
    return (
      <ProPageContainer surface="admin">
        <div className="keeco-cost-page">
          {detail === 'tokens' ? (
            <TokenDetail range={range} summary={summary} refresh={refresh} onBack={closeDetail} />
          ) : (
            <MissingDetail
              range={range}
              summary={summary}
              unattributed={unknown}
              stamp={stamp ?? ''}
              ratesHref={rebaseAdminHref(tenantRoute(tenantId, 'exchange-rates'), pathname)}
              refresh={refresh}
              onBack={closeDetail}
            />
          )}
          {stale}
        </div>
      </ProPageContainer>
    );
  }

  return (
    <ProPageContainer surface="admin">
      <div className="keeco-cost-page">
        <PageHeader
          title="用量分析"
          description="按日期查看本企业的请求、Token 与费用，并按智能体或模型拆分。"
          actions={
            <>
              {refresh}
              <Button
                icon={<Download size={14} aria-hidden />}
                disabled={!report}
                onClick={() => setExporting(true)}
              >
                导出
              </Button>
            </>
          }
        />
        {tenantId && (
          <ListToolbar>
            <CostRangeFields
              inline
              range={range}
              billing={report?.billingPeriod}
              onChange={changeRange}
            />
          </ListToolbar>
        )}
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
                label="Token 用量"
                icon={Hash}
                unavailable={summary.tokens === null}
                value={countLabel(summary.tokens)}
                meta={
                  '输入 ' +
                  countLabel(summary.input) +
                  ' · 输出 ' +
                  countLabel(summary.output) +
                  (summary.missingTokens ? '（部分）' : '')
                }
                to={detailHref('tokens')}
              />
              <MetricCard
                label="费用"
                icon={Coins}
                unavailable={!mainCost && moneyLabel(summary) === '未返回'}
                value={
                  mainCost
                    ? formatMoney(mainCost.currency, mainCost.amount) +
                      (summary.missingCost ? '（部分）' : '')
                    : moneyLabel(summary)
                }
                meta={
                  [
                    ...otherCosts.map((item) => '另有 ' + formatMoney(item.currency, item.amount)),
                    summary.directBilling ? '提供方直接结算 ' + summary.directBilling + ' 条' : '',
                    otherCosts.length ? '各币种分别汇总' : ''
                  ]
                    .filter(Boolean)
                    .join(' · ') || (mainCost ? mainCost.currency + ' 合计' : '费用未返回')
                }
              />
              <MetricCard
                label="请求数"
                icon={Activity}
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
            <PagePanel
              title="用量趋势"
              description={
                range.start === range.end ? '按小时统计' : '按天统计，点击某一天查看当日用量'
              }
              className="keeco-cost-trend"
            >
              <InlineTabs
                aria-label="趋势指标"
                activeKey={metric}
                items={metrics}
                onChange={(key) => update({ metric: key })}
              />
              <CostTrend
                report={report}
                range={range}
                metric={metric}
                onDay={(date) => changeRange({ period: 'day', start: date, end: date })}
              />
              {note && <p className="keeco-cost-caption">{note}</p>}
            </PagePanel>
            <PagePanel title="用量分布" flush>
              <div className="keeco-cost-tabs">
                <InlineTabs
                  aria-label="用量分布"
                  activeKey={distribution}
                  items={distributions}
                  onChange={(key) => update({ distribution: key })}
                />
              </div>
              <DataTable<CostGroup>
                className="keeco-cost-table"
                sticky={false}
                zebra={false}
                rowKey={(row) => row.id ?? 'unattributed-row'}
                dataSource={rows ?? []}
                pagination={{ pageSize: 20, hideOnSinglePage: true }}
                scroll={{ x: 'max-content' }}
                locale={{
                  emptyText:
                    distribution === 'agent' ? '此日期范围暂无智能体记录' : '此日期范围暂无模型记录'
                }}
                columns={[
                  {
                    title: distribution === 'agent' ? '智能体' : '模型',
                    render: (_, row) => {
                      const name =
                        row.label ??
                        row.id ??
                        (distribution === 'agent' ? '未归因智能体' : '未记录模型');
                      if (!row.id) return <span className="keeco-cost-muted">{name}</span>;
                      return (
                        <Link
                          className="keeco-cost-object-link"
                          title="查看相关模型请求"
                          to={tracesHref(
                            distribution === 'agent' ? { agentId: row.id } : { model: row.id }
                          )}
                        >
                          {name}
                        </Link>
                      );
                    }
                  },
                  { title: '请求数', align: 'right', render: (_, row) => countLabel(row.requests) },
                  {
                    title: '输入 / 输出 Tokens',
                    align: 'right',
                    render: (_, row) => countLabel(row.input) + ' / ' + countLabel(row.output)
                  },
                  {
                    title: '总 Tokens',
                    align: 'right',
                    render: (_, row) =>
                      countLabel(row.tokens) +
                      (row.missingTokens && row.tokens !== null ? '（部分）' : '')
                  },
                  { title: '费用', align: 'right', render: (_, row) => moneyLabel(row) }
                ]}
              />
            </PagePanel>
          </>
        )}
        {exporting && report && (
          <CostReportExport
            tenantId={tenantId}
            initialRange={range}
            billing={report.billingPeriod}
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
  onBack
}: {
  range: CostRange;
  summary: CostGroup;
  refresh: ReactNode;
  onBack: () => void;
}) {
  return (
    <>
      <PageHeader
        title="Token 构成"
        description={range.start + ' — ' + range.end + ' 的输入、输出与缓存 Token。'}
        back={{ label: '返回', onBack }}
        actions={refresh}
      />
      <PagePanel className="keeco-cost-detail">
        <DetailSection title="Token 用量">
          <FieldGrid
            items={[
              { label: '日期范围', value: range.start + ' — ' + range.end, wide: true },
              { label: '输入 Tokens', value: countLabel(summary.input) },
              { label: '输出 Tokens', value: countLabel(summary.output) },
              {
                label: '总 Tokens',
                value: countLabel(summary.tokens) + (summary.missingTokens ? '（部分）' : '')
              }
            ]}
          />
        </DetailSection>
        <DetailSection
          title="缓存明细"
          description="缓存为独立细项，不将这些数字再次加到总 Tokens。"
        >
          <FieldGrid
            items={[
              { label: '隐式缓存命中', value: countLabel(summary.implicitRead) },
              { label: '显式缓存读取', value: countLabel(summary.explicitRead) },
              { label: '显式缓存创建', value: countLabel(summary.cacheWrite) }
            ]}
          />
        </DetailSection>
      </PagePanel>
    </>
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
  const period = periodOptions.find((item) => item.value === range.period)?.label ?? range.period;
  const currencies = summary.costs.map((item) => item.currency).join('、') || '未返回';
  const items: DetailField[] = [
    { label: '日期范围', value: range.start + ' — ' + range.end },
    { label: '周期', value: period },
    { label: '币种', value: currencies },
    { label: '计量单位', value: 'Tokens；费用按原币种' },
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
      value: (
        <>
          {summary.missingRate +
            ' 次调用' +
            (summary.missingRateCurrencies?.length
              ? ' · ' + summary.missingRateCurrencies.join('、')
              : '')}{' '}
          <Link className="keeco-cost-inline-link" to={ratesHref}>
            查看汇率
          </Link>
        </>
      )
    });
  items.push(
    { label: '未归因智能体', value: unattributed + ' 条请求' },
    { label: '本次读取', value: stamp }
  );
  return (
    <>
      <PageHeader
        title="统计缺口"
        description="列出缺少费用、Token、汇率或智能体归因的调用。"
        back={{ label: '返回', onBack }}
        actions={refresh}
      />
      <StatusNotice as="p" tone="warning" role="status" className="keeco-cost-feedback">
        {gapSentence(summary, unattributed)}
      </StatusNotice>
      <PagePanel
        title="缺口明细"
        description="未归因请求保留在企业总量，不补成其他智能体的记录。"
        className="keeco-cost-detail"
      >
        <FieldGrid items={items} />
      </PagePanel>
    </>
  );
}
