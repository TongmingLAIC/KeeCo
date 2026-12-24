import dayjs from 'dayjs';
import type { ReactNode } from 'react';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { EnterpriseUsageTrend } from '@keeco/plugins/libraries/console/client/pages/shared/analysis/EnterpriseUsageTrend';
import {
  chartCurrency,
  costUnit,
  formatMoney,
  type CostReport,
  type CostRange
} from './costReport';

export type CostMetric = 'tokens' | 'cost' | 'requests';

export function CostTrend({
  id,
  report,
  range,
  metric,
  onDay,
  extra,
  note
}: {
  id: string;
  extra: ReactNode;
  note?: string;
  report: CostReport;
  range: CostRange;
  metric: CostMetric;
  onDay: (day: string) => void;
}) {
  const currency = chartCurrency(report.summary);
  const hourly = range.start === range.end;
  const points = new Map(report.trend.map((x) => [x.id, x]));
  const length = hourly ? 24 : dayjs(range.end).diff(dayjs(range.start), 'day') + 1;
  const series = Array.from({ length }, (_, i) => {
    const id = hourly
      ? range.start + ' ' + String(i).padStart(2, '0') + ':00'
      : dayjs(range.start).add(i, 'day').format('YYYY-MM-DD');
    const row = points.get(id);
    const label = hourly ? id.slice(11) : id.slice(5).replace('-', '/');
    const chartAmount = currency ? row?.costs.find((x) => x.currency === currency) : undefined;
    const others = row?.costs.filter((x) => x.currency !== currency) ?? [];
    const unconverted = new Set(row?.missingRateCurrencies ?? []);
    const otherLabel = others
      .map(
        (item) =>
          formatMoney(item.currency, item.amount) +
          (unconverted.has(item.currency) ? ' 缺少汇率' : '')
      )
      .join(' · ');
    const cost = chartAmount
      ? Number(chartAmount.amount)
      : others.length || row?.missingCost || row?.directBilling
        ? null
        : 0;
    const value =
      metric === 'cost'
        ? cost
        : metric === 'requests'
          ? (row?.requests ?? 0)
          : row
            ? row.tokens
            : 0;
    return {
      id,
      label,
      value,
      otherLabel: metric === 'cost' ? otherLabel : '',
      partial: metric === 'cost' ? row?.missingCost : metric === 'tokens' ? row?.missingTokens : 0
    };
  });
  const peak = series.reduce((max, x) => Math.max(max, x.value ?? 0), 0);
  const divisor = metric !== 'tokens' ? 1 : peak >= 10_000_000 ? 10_000 : peak >= 10_000 ? 1000 : 1;
  const unit =
    metric === 'tokens'
      ? divisor === 10_000
        ? '万 Token'
        : divisor === 1000
          ? 'Tokens · 千'
          : 'Tokens'
      : metric === 'requests'
        ? '请求数'
        : costUnit(currency);
  const data = series.map(({ id, label, value, partial, otherLabel }) => {
    const y = value === null ? null : value / divisor;
    const display = y == null ? '未返回' : y.toLocaleString('zh-CN', { maximumFractionDigits: 6 });
    return {
      x: label,
      y,
      display: display + (partial ? '*' : ''),
      detail: [y != null || !otherLabel ? display + (partial ? '（部分）' : '') : '', otherLabel]
        .filter(Boolean)
        .join(' · '),
      id
    };
  });
  return (
    <PagePanel
      title={
        <>
          企业用量 · <span>{unit}</span>
        </>
      }
      className="keeco-cost-trend"
      extra={extra}
    >
      <div id={id} role="tabpanel" aria-labelledby={id + '-' + metric + '-tab'}>
        <EnterpriseUsageTrend
          label={unit + '趋势，' + (hourly ? '按小时统计' : '按天统计，点击某一天查看当日用量')}
          metric={metric}
          data={data}
          onSelect={hourly ? undefined : (i) => onDay(data[i]!.id)}
        />
      </div>
      {note && <p className="keeco-cost-caption">{note}</p>}
    </PagePanel>
  );
}
