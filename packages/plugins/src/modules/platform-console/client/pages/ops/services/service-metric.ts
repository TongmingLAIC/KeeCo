/** Uptime and sampled service metrics for the operations console. */
export function formatDuration(seconds?: number): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  if (minutes > 0) return `${minutes} 分钟`;
  return `${total} 秒`;
}

export function formatMetricValue(value: number, unit: string): string {
  switch (unit) {
    case '%':
      return `${value.toFixed(1)}%`;
    case 'MB': {
      const text = value.toFixed(1);
      if (value < 1024 && Number(text) < 1024) return `${text} MB`;
      return `${(value / 1024).toFixed(2)} GB`;
    }
    case 'qps':
      return `${value.toFixed(1)} 次/秒`;
    case 'b/s': {
      if (value > 0 && value < 1024 && Number((value / 1024).toFixed(1)) === 0) {
        return `${Number(value.toPrecision(3))} B/s`;
      }
      const kilobytes = (value / 1024).toFixed(1);
      if (value < 1024 * 1024 && Number(kilobytes) < 1024) return `${kilobytes} KB/s`;
      return `${(value / 1024 / 1024).toFixed(1)} MB/s`;
    }
    case 'duration':
      return formatDuration(value);
    default:
      return `${Math.round(value)}`;
  }
}
