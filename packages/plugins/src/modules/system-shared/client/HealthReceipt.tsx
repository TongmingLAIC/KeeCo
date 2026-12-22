import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import { healthMetricLabel } from './HealthMetrics';
import type {
  DeviceReceipts,
  ReceiptRenderer,
  ReceiptFact
} from '@keeco/shared/pluginUI/deviceReceipt';

const health: ReceiptRenderer = ({ action, status, scope }) => {
  const facts: ReceiptFact[] = [];
  const { startAt, endAt } = scope;
  if (
    typeof startAt === 'string' &&
    typeof endAt === 'string' &&
    Number.isFinite(Date.parse(startAt)) &&
    Number.isFinite(Date.parse(endAt))
  ) {
    const metric = healthMetricLabel(action === 'health.steps' ? 'steps' : scope.kind);
    if (metric) facts.push(['指标', copy(metric)]);
    facts.push(['时间范围', formatFullDateTime(startAt) + ' – ' + formatFullDateTime(endAt)]);
    facts.push([
      '数据来源',
      scope.includeSources === true ? copy('本次请求包含来源') : copy('不包含')
    ]);
    if (scope.sourcesTruncated === true) facts.push(['来源范围', copy('系统未提供完整来源。')]);
  }
  return {
    status:
      status === 'completed' && typeof scope.hasReading === 'boolean'
        ? copy(scope.hasReading ? '已读取汇总' : '没有可见数据')
        : undefined,
    facts
  };
};

export default { 'health.steps': health, 'health.summary': health } satisfies DeviceReceipts;
