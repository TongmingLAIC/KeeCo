export const healthMetrics = {
  steps: { label: '步数合计', unitLabel: '步' },
  heartRate: { label: '平均心率', unitLabel: '次/分钟' },
  weight: { label: '最近一次体重', unitLabel: '千克' },
  sleep: { label: '睡眠时长', unitLabel: '分钟' },
  workout: { label: '运动时长', unitLabel: '分钟' }
} as const;

export function healthMetricLabel(kind: unknown) {
  return typeof kind === 'string' && Object.hasOwn(healthMetrics, kind)
    ? healthMetrics[kind as keyof typeof healthMetrics].label
    : undefined;
}
