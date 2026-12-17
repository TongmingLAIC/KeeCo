import type {
  MonitorAgentProfile,
  MonitorCost,
  MonitorRunMetrics,
  RunStatus
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';

const statuses: Record<RunStatus, string> = {
  pending: '排队中',
  running: '运行中',
  canceling: '取消中',
  succeeded: '成功',
  failed: '失败',
  canceled: '已取消'
};

export function sessionHref(sessionId: string, itemId?: string) {
  return (
    '/session/' +
    encodeURIComponent(sessionId) +
    (itemId ? '?' + new URLSearchParams({ highlightItem: itemId }) : '')
  );
}

export function runStatus(status: RunStatus) {
  return copy(statuses[status]);
}

export function finished(status: RunStatus) {
  return status === 'succeeded' || status === 'failed' || status === 'canceled';
}

export function duration(ms: number | null | undefined) {
  if (ms == null) return copy('未记录');
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 10_000) return Number((ms / 1000).toFixed(1)) + 's';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
  return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
}

export function shortTime(iso: string) {
  const time = new Date(iso);
  const today = time.toDateString() === new Date().toDateString();
  return time.toLocaleTimeString(interfaceLocale(), {
    ...(!today && { month: '2-digit', day: '2-digit' }),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
}

export function percentage(numerator: number, denominator: number) {
  if (!denominator) return '—';
  return (numerator / denominator).toLocaleString(interfaceLocale(), {
    style: 'percent',
    maximumFractionDigits: 1
  });
}

export function prices(costs: readonly MonitorCost[]) {
  return (
    costs
      .map(({ currency, costDecimal }) => {
        const amount = costDecimal.includes('.')
          ? costDecimal.replace(/0+$/, '').replace(/\.$/, '')
          : costDecimal;
        return currency + ' ' + amount;
      })
      .join(' · ') || copy('未记录')
  );
}

export function modelLabel(model: string) {
  return /^(?:connected\/.*\/)?[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(model)
    ? copy('模型') + ' · ' + model.slice(-8)
    : model;
}

export function agentKey(profile?: MonitorAgentProfile) {
  if (!profile) return 'unknown';
  return profile.kind === 'default' ? 'default' : profile.kind + ':' + profile.agentId;
}

export function agentName(profile?: MonitorAgentProfile) {
  if (!profile) return copy('未记录智能体');
  if (profile.kind === 'default') return 'KeeCo';
  const name =
    profile.name && profile.name !== '智能体'
      ? profile.name
      : copy('智能体') + ' · ' + profile.agentId.slice(-8);
  return profile.kind === 'debug' ? name + ' · ' + copy('调试') : name;
}

export function agentOptions(runs: MonitorRunMetrics[]) {
  const options = new Map<
    string,
    { label: string; count: number; profile: MonitorAgentProfile | undefined }
  >();
  const labels = new Set<string>();
  const repeated = new Set<string>();
  for (const { agentProfile: profile } of runs) {
    const key = agentKey(profile);
    const existing = options.get(key);
    if (existing) {
      existing.count++;
      continue;
    }
    const label = agentName(profile);
    if (labels.has(label)) repeated.add(label);
    labels.add(label);
    options.set(key, { label, count: 1, profile });
  }
  for (const option of options.values()) {
    const { profile, label } = option;
    if (profile && profile.kind !== 'default' && repeated.has(label))
      option.label += ' · ' + profile.agentId.slice(-8);
  }
  return options;
}
