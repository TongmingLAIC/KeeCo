import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import type { CostByCurrency, PriceCurrency } from './api';
import { i18n } from './i18n';
import { interfaceCopy } from './interfaceCopy';

/** Preserve the ledger precision and accept earlier statistics responses. */
export function originalCurrencyAmount(item: CostByCurrency): string {
  return String(item.costDecimal ?? item.cost ?? item.costCents / 100);
}

export function formatCost(cents: number): string {
  return `￥${(cents / 100).toLocaleString(interfaceLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export function formatCurrencyCost(
  cents: number,
  currency: PriceCurrency | string = 'CNY'
): string {
  const symbol = currency === 'USD' ? '$' : '￥';
  return `${symbol}${(cents / 100).toLocaleString(interfaceLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

/** @deprecated Prefer formatYuanByCurrency with authoritative `cost` fields. */
export function formatCostByCurrency(
  costs: CostByCurrency[] | undefined,
  fallbackCnyCents = 0
): string {
  const normalized = costs?.filter((item) => item.costCents !== 0) ?? [];
  if (normalized.length === 0) return formatCurrencyCost(fallbackCnyCents, 'CNY');
  const currencies = new Set(normalized.map((item) => item.currency));
  const originalMinorTotal = normalized.reduce((sum, item) => sum + item.costCents, 0);
  const includesNonCny = normalized.some((item) => item.currency !== 'CNY');
  if (includesNonCny && (currencies.size > 1 || originalMinorTotal !== fallbackCnyCents)) {
    return formatCurrencyCost(fallbackCnyCents, 'CNY');
  }
  return normalized.map((item) => formatCurrencyCost(item.costCents, item.currency)).join(' / ');
}

/** Parse authoritative major-unit cost from the statistics wire (number or decimal string). */
export function asYuan(value: number | string | null | undefined): number {
  if (value == null || value === '') return 0;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatYuan(yuan: number): string {
  return `￥${asYuan(yuan).toLocaleString(interfaceLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export function formatCurrencyYuan(yuan: number, currency: PriceCurrency | string = 'CNY'): string {
  const symbol = currency === 'USD' ? '$' : '￥';
  return `${symbol}${asYuan(yuan).toLocaleString(interfaceLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export function formatYuanByCurrency(
  costs: Array<Pick<CostByCurrency, 'currency' | 'cost'>> | undefined,
  fallbackCnyYuan = 0
): string {
  const normalized =
    costs
      ?.map((item) => ({ currency: item.currency, cost: asYuan(item.cost) }))
      .filter((item) => item.cost !== 0) ?? [];
  if (normalized.length === 0) return formatCurrencyYuan(fallbackCnyYuan, 'CNY');
  const currencies = new Set(normalized.map((item) => item.currency));
  const originalTotal = normalized.reduce((sum, item) => sum + item.cost, 0);
  const includesNonCny = normalized.some((item) => item.currency !== 'CNY');
  if (includesNonCny && (currencies.size > 1 || originalTotal !== asYuan(fallbackCnyYuan))) {
    return formatCurrencyYuan(fallbackCnyYuan, 'CNY');
  }
  return normalized.map((item) => formatCurrencyYuan(item.cost, item.currency)).join(' / ');
}

/**
 * Token 计量展示：
 * - 中文：xxxx.00 / xx.00万 / xxx.xx亿
 * - 英系：xxxx.00 / xx.00K / xxx.00M / xxx.00B（B = 10 亿）
 */
export function formatTokens(tokens: number, language?: string): string {
  const value = Number.isFinite(tokens) ? Math.max(0, Number(tokens)) : 0;
  const chinese = usesChineseTokenUnits(language);
  const units: ReadonlyArray<readonly [number, string]> = chinese
    ? [
        [1, ''],
        [10_000, '万'],
        [100_000_000, '亿']
      ]
    : [
        [1, ''],
        [1_000, 'K'],
        [1_000_000, 'M'],
        [1_000_000_000, 'B']
      ];
  const locale = chinese ? 'zh-CN' : 'en-US';
  let index = 0;
  for (let cursor = 0; cursor < units.length; cursor += 1) {
    if (value >= units[cursor]![0]) index = cursor;
  }
  while (index < units.length - 1) {
    const [size, label] = units[index]!;
    const text =
      size === 1
        ? Math.round(value).toLocaleString(locale)
        : (value / size).toLocaleString(locale, { maximumFractionDigits: 2, useGrouping: false });
    const displayed = size === 1 ? Math.round(value) : Number(text);
    if (displayed * size < units[index + 1]![0]) return label ? `${text}${label}` : text;
    index += 1;
  }
  const [size, label] = units[index]!;
  const text = (value / size).toLocaleString(locale, {
    maximumFractionDigits: 2,
    useGrouping: false
  });
  return `${text}${label}`;
}

function usesChineseTokenUnits(language?: string): boolean {
  const lang = language ?? i18n.resolvedLanguage ?? i18n.language ?? 'zh-CN';
  return String(lang).toLowerCase().startsWith('zh');
}

export function formatMillisecondsAsSeconds(milliseconds: number): string {
  const seconds = milliseconds / 1000;
  return `${seconds.toLocaleString(interfaceLocale(), {
    maximumFractionDigits: 3
  })} s`;
}

/** Coarse elapsed-time label, e.g. 5400 → 「1 小时 30 分钟」. */
export function formatSecondsAsDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  if (minutes > 0) return `${minutes} 分钟`;
  return `${total} 秒`;
}

export function formatTokenWindow(tokens: string | number | null | undefined): string {
  if (typeof tokens === 'string') {
    const raw = tokens.trim();
    if (!raw) return '-';
    const parsed = parseTokenWindow(raw);
    return parsed === null ? raw : formatTokenWindow(parsed);
  }
  if (!tokens || tokens <= 0 || !Number.isSafeInteger(tokens)) return '-';
  const steps: ReadonlyArray<readonly [number, string]> = [
    [1_000, 'K'],
    [1_000_000, 'M'],
    [1_000_000_000, 'B']
  ];
  const rounded = (value: number, unit: number): number =>
    unit >= 1_000_000 ? Number((value / unit).toFixed(1)) : Math.round(value / unit);
  let size = 1;
  let label = '';
  for (const [next, nextLabel] of steps) {
    if (tokens < next && rounded(tokens, size) < 1000) break;
    size = next;
    label = nextLabel;
  }
  if (!label) return `${tokens}`;
  return `${rounded(tokens, size)}${label}`;
}

export function parseTokenWindow(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  const raw = (value ?? '').trim();
  if (raw === '') return 0;

  const normalized = raw.replace(/[,，\s]/g, '');
  const match = normalized.match(/^(\d+(?:\.\d+)?)([kKmM])?$/);
  if (!match) return null;

  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return null;

  const suffix = match[2]?.toLowerCase();
  if (!suffix && !Number.isInteger(amount)) return null;

  const multiplier = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1000 : 1;
  const tokens = amount * multiplier;
  const rounded = Math.round(tokens);
  if (Math.abs(tokens - rounded) > 1e-6 || !Number.isSafeInteger(rounded)) return null;
  return rounded;
}

export function formatFullDateTime(value: string | null | undefined): string {
  const date = parseDate(value);
  if (!date) return '—';

  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  ].join(' ');
}

/** Compact local activity time; callers can expose the complete timestamp in a tooltip. */
export function formatActivityDateTime(value: string | null | undefined, now = new Date()): string {
  const date = parseDate(value);
  if (!date) return '—';
  const day = (instant: Date) =>
    `${instant.getFullYear()}-${pad(instant.getMonth() + 1)}-${pad(instant.getDate())}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const label =
    day(date) === day(now)
      ? interfaceCopy('今天')
      : day(date) === day(yesterday)
        ? interfaceCopy('昨天')
        : date.getFullYear() === now.getFullYear()
          ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
          : day(date);
  return `${label} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    invited: '邀请中',
    none: '无实例',
    active: '启用',
    suspended: '停用',
    archived: '归档',
    creating: '创建中',
    starting: '启动中',
    running: '运行中',
    stopped: '已停止',
    degraded: '降级',
    pending: '等待中',
    scheduled: '已调度',
    queued: '排队中',
    rejected: '已拒绝',
    evicted: '已驱逐',
    recovering: '恢复中',
    unhealthy: '异常',
    failed: '失败',
    missing: '丢失'
  };
  return labels[status] ?? status;
}

export function percentLabel(value: number): string {
  return `${Math.round(value)}%`;
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}
