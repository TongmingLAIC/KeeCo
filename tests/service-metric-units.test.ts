import { describe, expect, it } from 'vitest';
import { formatMetricValue } from '../packages/plugins/src/modules/platform-console/client/pages/ops/services/service-metric.js';

describe('formatMetricValue', () => {
  it('keeps ordinary metric labels', () => {
    expect(formatMetricValue(512, 'MB')).toBe('512.0 MB');
    expect(formatMetricValue(12.5, 'qps')).toBe('12.5 次/秒');
    expect(formatMetricValue(512, 'b/s')).toBe('0.5 KB/s');
    expect(formatMetricValue(90, 'duration')).toBe('1 分钟');
  });

  it('rolls rounded binary labels into the next unit', () => {
    expect(formatMetricValue(1023.95, 'MB')).toBe('1.00 GB');
    expect(formatMetricValue(40, 'b/s')).toBe('40 B/s');
    expect(formatMetricValue(0.4, 'b/s')).toBe('0.4 B/s');
    expect(formatMetricValue(1_048_525, 'b/s')).toBe('1.0 MB/s');
  });
});
