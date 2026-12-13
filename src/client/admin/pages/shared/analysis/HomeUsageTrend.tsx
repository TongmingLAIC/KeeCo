import { Tooltip } from '@keeco/components/basic';
import {
  formatAxisValue,
  formatMetricValue,
  type AnalysisPoint,
  type AnalysisTrendMetric
} from './analysisMetrics';
import './HomeUsageTrend.css';

/** CSS plot preserves readable text at every viewport width. Values come from usage statistics. */
export function HomeUsageTrend({
  data,
  metric,
  interval
}: {
  data: AnalysisPoint[];
  metric: AnalysisTrendMetric;
  interval: 'hour' | 'day' | 'month';
}) {
  const maximum = Math.max(0, ...data.map((point) => point.y));
  const magnitude = maximum > 0 ? 10 ** Math.floor(Math.log10(maximum)) : 1;
  const ratio = maximum / magnitude;
  const rawStep = ratio <= 2 ? magnitude / 2 : ratio <= 5 ? magnitude : magnitude * 2;
  const step = metric === 'requests' || metric === 'tokens' ? Math.max(1, rawStep) : rawStep;
  const tickCount = maximum > 0 ? Math.ceil(maximum / step) : 3;
  const ceiling = step * tickCount;
  const tickIndices = new Set(
    Array.from({ length: Math.min(7, data.length) }, (_, i) =>
      Math.round((i * (data.length - 1)) / Math.max(1, Math.min(7, data.length) - 1))
    )
  );
  return (
    <div className="keeco-home-trend" aria-label="用量趋势">
      <div className="keeco-home-trend-axis" aria-hidden>
        {Array.from({ length: tickCount + 1 }, (_, index) => tickCount - index).map((tick) => (
          <span key={tick}>{formatAxisValue(step * tick, metric)}</span>
        ))}
      </div>
      <ol
        className="keeco-home-trend-series"
        data-dense={data.length > 14}
        aria-label={
          interval === 'day' ? '每日用量' : interval === 'hour' ? '每小时用量' : '每月用量'
        }
      >
        {data.map((point, index) => (
          <li key={index}>
            <Tooltip title={`${point.x} · ${formatMetricValue(point.y, metric)}`}>
              <div
                className="keeco-home-trend-column"
                tabIndex={0}
                aria-label={`${point.x}：${formatMetricValue(point.y, metric)}`}
              >
                <span
                  className="keeco-home-trend-bar"
                  data-latest={index === data.length - 1}
                  style={{ height: `${(Math.max(0, point.y) / ceiling) * 100}%` }}
                />
              </div>
            </Tooltip>
            <span className="keeco-home-trend-date" aria-hidden>
              {tickIndices.has(index)
                ? interval !== 'day' || index === 0 || point.x.endsWith('/01')
                  ? point.x
                  : point.x.slice(-2)
                : ''}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
