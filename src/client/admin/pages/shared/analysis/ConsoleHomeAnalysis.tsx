import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Bot, CircleUserRound } from 'lucide-react';
import { Button, InlineTabs } from '@keeco/components/basic';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import type { UsageSummary } from '@keeco/shared/api';
import { formatYuan } from '@keeco/shared/domain';
import { buildTenantNavigation } from '../../../navigation';
import { rebaseAdminHref, useAdminRouteQuery } from '../../../routing';
import {
  activeUserCallVolumeRanking,
  rankBreakdown,
  successRate,
  trendToPoints,
  type AnalysisRankItem,
  type AnalysisTrendMetric
} from './analysisMetrics';
import {
  analysisTrendInterval,
  type AnalysisRangeValue,
  type AnalysisSpecialPeriod
} from './analysisTimeRange';
import { HomeUsageTrend } from './HomeUsageTrend';
import './ConsoleHomeAnalysis.css';

/** Compact homepage projection of the existing usage authority. */
export function ConsoleHomeAnalysis({
  usage,
  range,
  period,
  loading,
  failed = false,
  memberCount,
  modelStatus
}: {
  usage?: UsageSummary;
  range: AnalysisRangeValue;
  period?: AnalysisSpecialPeriod;
  loading: boolean;
  failed?: boolean;
  memberCount?: number;
  modelStatus?: { loading: boolean; error: boolean; retry: () => void };
}) {
  const [metric, setMetric] = useState<AnalysisTrendMetric>('requests');
  const { user } = useAuth();
  const location = useLocation();
  const { tid } = useAdminRouteQuery();
  const navigation = buildTenantNavigation(tid || user?.tenantId || '');
  function entry(key: string, label: string) {
    const item = navigation.find((candidate) => candidate.key === key);
    if (
      !item ||
      (item.requiredAnyPermissions &&
        !item.requiredAnyPermissions.some((permission) =>
          hasPermission(user?.roles ?? [], permission)
        ))
    )
      return null;
    return <Link to={rebaseAdminHref(item.to, location.pathname)}>{label}</Link>;
  }
  const interval = analysisTrendInterval(range, period);
  const points = trendToPoints(usage?.trend ?? [], metric, interval, range);
  const models = rankBreakdown(usage?.byModel, 'requests', 4);
  const callers = activeUserCallVolumeRanking(usage).slice(0, 3);
  const agents = rankBreakdown(usage?.byAgent, 'requests', 3);
  const rate = successRate(usage?.trend ?? []);
  const days = Math.max(1, range[1].startOf('day').diff(range[0].startOf('day'), 'day') + 1);
  const totals = usage?.totals;
  const pendingOnly = Boolean(usage?.meta?.hasMissingEvents && totals?.requestCount === 0);
  const activeUsers = pendingOnly ? undefined : usage?.activeUserCount;
  const rawCost = totals?.cost;
  const missingCost = Boolean(
    totals?.unpricedRequestCount ||
    totals?.unconvertedRequestCount ||
    (totals?.pricingStatus && totals.pricingStatus !== 'complete')
  );
  const knownCost =
    !pendingOnly &&
    !missingCost &&
    rawCost != null &&
    String(rawCost).trim() !== '' &&
    Number.isFinite(Number(rawCost));
  const knownTokens = totals && !pendingOnly && !totals.missingUsageRequestCount;
  const cost = knownCost ? formatYuan(Number(rawCost)) : '—';
  const averageCost = knownCost ? formatYuan(Number(rawCost) / days) : '—';
  const metrics = [
    { label: '本期成本', value: cost, note: `日均 ${averageCost}` },
    {
      label: '本期 Token',
      value: knownTokens ? formatHomeTokens(totals.totalTokens) : '—',
      note: `日均 ${knownTokens ? formatHomeTokens(totals.totalTokens / days) : '—'}`
    },
    {
      label: '本期调用',
      value: totals && !pendingOnly ? totals.requestCount.toLocaleString() : '—',
      note: `成功率 ${rate == null ? '—' : `${rate}%`}`
    },
    {
      label: '活跃用户',
      value: activeUsers == null ? '—' : activeUsers.toLocaleString(),
      note: `占成员 ${activeUsers != null && memberCount ? `${Math.round((activeUsers / memberCount) * 1000) / 10}%` : '—'}`
    }
  ];
  const feedback = [
    usage?.meta?.isRecalculating && '用量正在重新计算。',
    usage?.meta?.hasMissingEvents && '部分用量尚未归集。',
    Boolean(totals?.unpricedRequestCount) && '部分请求缺少价格。',
    Boolean(totals?.unconvertedRequestCount) && '部分请求缺少结算汇率。',
    missingCost &&
      !totals?.unpricedRequestCount &&
      !totals?.unconvertedRequestCount &&
      '成本计量不完整。',
    Boolean(totals?.missingUsageRequestCount) && '部分请求缺少 Token 计量。'
  ]
    .filter(Boolean)
    .join('');
  const quiet = !usage && (loading || failed);
  const unavailable = quiet ? '' : '数据暂不可用';
  return (
    <div className="keeco-console-home-analysis" aria-busy={loading}>
      {feedback && (
        <StatusNotice as="p" tone="info" role="status" className="keeco-home-feedback">
          {feedback}
        </StatusNotice>
      )}
      <div className="keeco-console-home-metrics">
        {metrics.map((item) => (
          <section className="keeco-console-home-metric" key={item.label}>
            <span>{item.label}</span>
            <strong>{item.value}</strong>
            <small>{item.note}</small>
          </section>
        ))}
      </div>
      <div className="keeco-console-home-charts">
        <section className="keeco-console-home-chart">
          <div className="keeco-console-home-heading">
            <h2>用量趋势</h2>
            {entry('usage', '用量明细')}
          </div>
          <InlineTabs
            activeKey={metric}
            onChange={(key) => setMetric(key as AnalysisTrendMetric)}
            items={[
              { key: 'requests', label: '调用次数' },
              { key: 'tokens', label: 'Token' },
              { key: 'cost', label: '成本' }
            ]}
          />
          {!usage ? (
            loading ? (
              <ContentState busy title={'正在加载用量'} className="keeco-console-home-empty" />
            ) : failed ? null : (
              <StatusNotice
                as="p"
                tone="warning"
                className="keeco-console-home-empty"
                role="status"
              >
                数据暂不可用
              </StatusNotice>
            )
          ) : usage.totals.requestCount === 0 && usage.meta?.hasMissingEvents !== true ? (
            <StatusNotice as="p" tone="neutral" className="keeco-console-home-empty" role="status">
              所选日期内暂无调用
            </StatusNotice>
          ) : metric === 'cost' && !knownCost && usage ? (
            <StatusNotice as="p" tone="info" className="keeco-console-home-empty" role="status">
              成本计量不完整
            </StatusNotice>
          ) : metric === 'tokens' && !knownTokens && usage ? (
            <StatusNotice as="p" tone="info" className="keeco-console-home-empty" role="status">
              Token 计量不完整
            </StatusNotice>
          ) : pendingOnly ? (
            <ContentState busy title={'正在归集用量'} className="keeco-console-home-empty" />
          ) : usage?.trend ? (
            <HomeUsageTrend data={points} metric={metric} interval={interval} />
          ) : (
            <StatusNotice as="p" tone="warning" className="keeco-console-home-empty" role="status">
              {unavailable}
            </StatusNotice>
          )}
        </section>
        <section className="keeco-console-home-chart">
          <div className="keeco-console-home-heading">
            <h2>模型用量</h2>
            {entry('models', '模型')}
          </div>
          {modelStatus?.error && (
            <StatusNotice as="div" tone="error" role="alert" className="keeco-home-feedback">
              <span>{models.length ? '模型排行刷新失败，显示上次结果' : '模型排行加载失败'}</span>
              <Button type="link" onClick={modelStatus.retry} loading={modelStatus.loading}>
                重试排行
              </Button>
            </StatusNotice>
          )}
          {(!modelStatus?.error || models.length > 0) && (
            <>
              <HomeRanking
                items={models}
                available={Boolean(usage?.byModel)}
                empty="暂无模型用量"
                unavailable={quiet ? '' : modelStatus?.loading ? '正在加载' : '数据暂不可用'}
                numericHeader={interfaceCopy('调用')}
              />
              {!quiet && <small>按调用次数排序</small>}
            </>
          )}
        </section>
      </div>
      <div className="keeco-console-home-rankings">
        <section>
          <div className="keeco-console-home-heading">
            <h2>活跃用户</h2>
            {entry('users', '成员')}
          </div>
          <HomeRanking
            items={callers}
            icon="user"
            available={Boolean(usage?.byUser)}
            empty="暂无活跃用户"
            unavailable={unavailable}
          />
        </section>
        <section>
          <div className="keeco-console-home-heading">
            <h2>智能体调用</h2>
            {entry('agent-runtime-observability', '运行监控')}
          </div>
          <HomeRanking
            items={agents}
            icon="agent"
            available={Boolean(usage?.byAgent)}
            empty="暂无智能体调用"
            unavailable={unavailable}
          />
        </section>
      </div>
    </div>
  );
}

function HomeRanking({
  items,
  available,
  empty,
  unavailable,
  icon,
  numericHeader
}: {
  items: AnalysisRankItem[];
  available: boolean;
  empty: string;
  unavailable: string;
  icon?: 'user' | 'agent';
  /** Column label above the numeric column; purely visual, values self-describe. */
  numericHeader?: string;
}) {
  if (!items.length) {
    const message = available ? empty : unavailable;
    if (!message) return null;
    return (
      <StatusNotice as="p" tone="info" className="keeco-console-home-empty" role="status">
        {message}
      </StatusNotice>
    );
  }
  return (
    <>
      {numericHeader && (
        <div className="keeco-console-home-ranking-header" aria-hidden="true">
          <span>{numericHeader}</span>
        </div>
      )}
      <ol className="keeco-console-home-ranking">
        {items.map((item, index) => (
          <li key={item.id}>
            {icon === 'user' ? (
              <CircleUserRound size={18} aria-hidden />
            ) : icon === 'agent' ? (
              <Bot size={18} aria-hidden />
            ) : (
              <small>{index + 1}</small>
            )}
            <span title={item.title}>{item.title}</span>
            <span>
              {item.display}
              {icon ? ' 次' : ''}
            </span>
          </li>
        ))}
      </ol>
    </>
  );
}

function formatHomeTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)} M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)} K`;
  return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}
