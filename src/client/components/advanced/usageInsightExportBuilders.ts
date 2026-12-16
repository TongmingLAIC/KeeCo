import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import type {
  UsageBillingPeriod,
  UsageBreakdown,
  UsageTrendPoint,
  UsageTotals,
  UsageStatisticsMeta
} from '../../shared/api';
import {
  CACHE_TOKEN_SERIES,
  EMPTY_CACHE_TOKEN_BUCKETS,
  formatCacheTokenCaption,
  resolveCacheTokenBuckets,
  sumCacheTokenBuckets
} from '../../shared/cacheTokens';
import {
  formatCost,
  formatCostByCurrency,
  formatTokens,
  originalCurrencyAmount
} from '../../shared/format';
import {
  formatBillingPeriodRange,
  formatUsageCallVolumeBucket,
  usageCallVolumeDimension,
  type UsageCallVolumePeriod
} from './UsageCallVolumeChart';
import type {
  UsageInsightMetric,
  UsageInsightSubject,
  UsageInsightSummary
} from './UsageInsightBoard';

export type UsageInsightExportFormat = 'excel' | 'png';

export type UsageInsightExportPhase =
  | 'idle'
  | 'config'
  | 'fetching'
  | 'building'
  | 'rendering'
  | 'preview'
  | 'downloading'
  | 'done'
  | 'error';

export interface UsageInsightExportPayload {
  /** A platform ledger snapshot carries exact per-currency amounts on every row. */
  ledger?: { from: string; to: string; meta?: UsageStatisticsMeta };
  summary: UsageInsightSummary;
  trend: UsageTrendPoint[];
  billingPeriod?: UsageBillingPeriod;
  breakdown?: UsageBreakdown[];
  modelBreakdown?: UsageBreakdown[];
  apiKeyBreakdown?: UsageBreakdown[];
}

export interface UsageInsightExportBuildInput {
  brandName: string;
  subject: UsageInsightSubject;
  period: UsageCallVolumePeriod;
  anchorDate: Date;
  metrics: readonly UsageInsightMetric[];
  payload: UsageInsightExportPayload;
  breakdownTitle?: string;
  modelBreakdownTitle?: string;
  apiKeyBreakdownTitle?: string;
  /** 水印中的导出时间；默认取生成时刻。 */
  exportedAt?: Date;
}

export type UsageInsightExportCell = string | number;

export interface UsageInsightExportSheet {
  sheet: string;
  data: UsageInsightExportCell[][];
}

const METRIC_LABELS: Record<UsageInsightMetric, string> = {
  tokens: 'Token 用量',
  cost: '费用',
  requests: '请求数'
};

export function usageInsightExportPhaseLabel(
  phase: UsageInsightExportPhase,
  format: UsageInsightExportFormat
): string {
  if (phase === 'fetching') {
    return '正在按所选时间范围按需查询用量数据（趋势与分布），请稍候…';
  }
  if (phase === 'building') {
    return format === 'excel' ? '正在生成 Excel 内容…' : '正在生成长图内容…';
  }
  if (phase === 'rendering') return '正在渲染长图，请勿刷新或离开页面…';
  if (phase === 'preview') return '长图已生成，请预览确认后再下载';
  if (phase === 'downloading') return '正在下载文件…';
  if (phase === 'done') return '导出完成';
  if (phase === 'error') return '导出失败';
  return '';
}

/** Export data source and actual loading state. */
export function usageInsightExportOnDemandHint(needsFetch: boolean): string {
  if (needsFetch) {
    return '将查询所选时间范围的数据后生成文件。';
  }
  return '将使用当前已加载的数据生成文件。';
}

export function usageInsightExportFetchingDetail(): string {
  return '正在读取所选时间范围的趋势与分布…';
}

export function formatUsageInsightExportPeriodCaption(
  period: UsageCallVolumePeriod,
  anchorDate: Date,
  billingPeriod?: UsageBillingPeriod
): string {
  const date = Number.isNaN(anchorDate.getTime()) ? new Date() : anchorDate;
  if (period === 'billing') {
    return `最近结算周期 · ${formatBillingPeriodRange(billingPeriod)}`;
  }
  if (period === 'day') {
    return `自然日 · ${date.getMonth() + 1}-${date.getDate()}`;
  }
  if (period === 'week') {
    const weekStart = startOfLocalWeek(date);
    const weekEnd = addDays(weekStart, 6);
    return `自然周 · ${weekStart.getMonth() + 1}-${weekStart.getDate()} - ${
      weekEnd.getMonth() + 1
    }-${weekEnd.getDate()}`;
  }
  if (period === 'year') return `自然年 · ${date.getFullYear()}`;
  return `自然月 · ${date.getFullYear()}-${date.getMonth() + 1}`;
}

export function buildUsageInsightExportFilename(
  subjectName: string,
  period: UsageCallVolumePeriod,
  anchorDate: Date,
  metrics: UsageInsightMetric[],
  format: UsageInsightExportFormat,
  billingPeriod?: UsageBillingPeriod
): string {
  const periodPart = formatUsageInsightExportPeriodCaption(
    period,
    anchorDate,
    billingPeriod
  ).replace(/\s+/g, '');
  const metricPart = metrics.map((metric) => METRIC_LABELS[metric].replace(/\s+/g, '')).join('-');
  const safeName = subjectName.replace(/[\\/:*?"<>|]+/g, '_').trim() || '用量洞察';
  const ext = format === 'excel' ? 'xlsx' : 'png';
  return `用量洞察_${safeName}_${periodPart}_${metricPart}.${ext}`;
}

export function countUsageInsightExportHtmlSections(
  metrics: UsageInsightMetric[],
  _payload: UsageInsightExportPayload
): number {
  void _payload;
  // 每个勾选指标一个顶部分区；分布嵌在对应指标分区内，按该指标取值。
  return metrics.length;
}

export function buildUsageInsightExportHtml(
  input: UsageInsightExportBuildInput,
  ledgerSheets?: UsageInsightExportSheet[]
): string {
  const resolved = resolveExportBuildInput(input);
  const periodCaption = formatUsageInsightExportPeriodCaption(
    resolved.period,
    resolved.anchorDate,
    resolved.payload.billingPeriod
  );
  const dimension = usageCallVolumeDimension(resolved.period);
  const teamLine = formatUsageInsightSubjectTeam(resolved.subject);
  const exportTime = formatUsageInsightExportTimestamp(input.exportedAt ?? new Date());
  const sections = resolved.payload.ledger
    ? renderPlatformLedger(ledgerSheets ?? platformLedgerSheets(resolved))
    : resolved.metrics.map((metric) => renderMetricSection(metric, resolved, dimension)).join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>用量洞察导出</title>
  <style>${exportHtmlStyles()}</style>
</head>
<body>
  <article class="uie-export-root">
    ${renderExportWatermark(input.brandName, exportTime)}
    <header class="uie-export-header">
      <div>
        <h1>${escapeHtml(resolved.subject.name)}</h1>
        ${teamLine ? `<p class="uie-export-team">${escapeHtml(teamLine)}</p>` : ''}
        <p class="uie-export-meta">${escapeHtml(periodCaption)}</p>
      </div>
    </header>
    ${sections}
  </article>
</body>
</html>`;
}

export function formatUsageInsightExportTimestamp(date: Date = new Date()): string {
  const safe = Number.isNaN(date.getTime()) ? new Date() : date;
  const y = safe.getFullYear();
  const m = String(safe.getMonth() + 1).padStart(2, '0');
  const d = String(safe.getDate()).padStart(2, '0');
  const hh = String(safe.getHours()).padStart(2, '0');
  const mm = String(safe.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function renderExportWatermark(brandName: string, exportTime: string): string {
  const line = `${brandName.trim()}\n${exportTime}`;
  const tiles = Array.from({ length: 18 }, (_, index) => {
    const col = index % 3;
    const row = Math.floor(index / 3);
    const left = 8 + col * 34;
    const top = 6 + row * 18;
    return `<span class="uie-export-watermark-tile" style="left:${left}%;top:${top}%">${escapeHtml(
      line
    ).replace(/\n/g, '<br />')}</span>`;
  }).join('');
  return `<div class="uie-export-watermark" aria-hidden="true">${tiles}</div>`;
}

/** 与洞察板一致：有趋势时按趋势聚合指标，避免与页面展示口径不一致。 */
export function resolveUsageInsightExportSummary(
  payload: UsageInsightExportPayload
): UsageInsightSummary {
  if (payload.trend.length > 0) {
    return aggregateTrendSummary(payload.trend);
  }
  return payload.summary;
}

export function formatUsageInsightSubjectTeam(subject: UsageInsightSubject): string | null {
  if (Array.isArray(subject.path)) {
    const parts = subject.path.map((part) => part.trim()).filter(Boolean);
    return parts.length > 0 ? parts.join(' / ') : null;
  }
  if (typeof subject.path === 'string') {
    const trimmed = subject.path.trim();
    return trimmed || null;
  }
  return null;
}

export async function buildUsageInsightExportExcel(
  input: UsageInsightExportBuildInput,
  sheets = buildUsageInsightExportSheets(input)
): Promise<Blob> {
  const writeExcelFile = (await import('write-excel-file/browser')).default;
  if (!input.payload.ledger) return writeExcelFile(sheets).toBlob();
  return writeExcelFile(
    sheets.map((sheet) => {
      const widths: number[] = [];
      for (const row of sheet.data) {
        row.forEach((cell, index) => {
          const length = String(cell).replace(/[^\x20-\x7e]/gu, '  ').length;
          widths[index] = Math.max(widths[index] ?? 10, Math.min(64, length + 3));
        });
      }
      return { ...sheet, columns: widths.map((width) => ({ width })) };
    })
  ).toBlob();
}

export function buildUsageInsightExportSheets(
  input: UsageInsightExportBuildInput
): UsageInsightExportSheet[] {
  const resolved = resolveExportBuildInput(input);
  if (resolved.payload.ledger) return platformLedgerSheets(resolved);
  const periodCaption = formatUsageInsightExportPeriodCaption(
    resolved.period,
    resolved.anchorDate,
    resolved.payload.billingPeriod
  );
  const dimension = usageCallVolumeDimension(resolved.period);
  const teamLine = formatUsageInsightSubjectTeam(resolved.subject);
  const summaryData: UsageInsightExportCell[][] = [['对象', resolved.subject.name]];
  if (teamLine) summaryData.push(['团队', teamLine]);
  summaryData.push(['时间范围', periodCaption], [], ['指标', '主值', '细分']);

  for (const metric of resolved.metrics) {
    const card = metricCardValues(metric, resolved.payload.summary, resolved.subject.scope);
    summaryData.push([card.label, card.valueText, card.detailText]);
  }

  const trendHeader = ['时间'];
  if (resolved.metrics.includes('tokens')) {
    trendHeader.push(
      'Token总量',
      '输入',
      '输出',
      ...CACHE_TOKEN_SERIES.map((series) => series.label)
    );
  }
  if (resolved.metrics.includes('cost')) trendHeader.push('费用(分)');
  if (resolved.metrics.includes('requests')) {
    trendHeader.push('请求数', '成功', '失败');
  }
  const trendData: UsageInsightExportCell[][] = [trendHeader];

  for (const point of resolved.payload.trend) {
    const row: UsageInsightExportCell[] = [formatUsageCallVolumeBucket(point.bucket, dimension)];
    if (resolved.metrics.includes('tokens')) {
      const cache = resolveCacheTokenBuckets(point);
      row.push(
        point.totalTokens,
        point.promptTokens,
        point.completionTokens,
        ...CACHE_TOKEN_SERIES.map((series) => cache[series.key])
      );
    }
    if (resolved.metrics.includes('cost')) row.push(point.costCents);
    if (resolved.metrics.includes('requests')) {
      row.push(point.requestCount, point.successCount, point.failureCount);
    }
    trendData.push(row);
  }

  const sheets: UsageInsightExportSheet[] = [
    { sheet: '汇总', data: summaryData },
    { sheet: '趋势', data: trendData }
  ];

  if (resolved.payload.breakdown?.length) {
    sheets.push(
      buildBreakdownSheet(
        resolved.breakdownTitle || '智能体分布',
        resolved.payload.breakdown,
        resolved.metrics,
        '未知智能体'
      )
    );
  }
  if (resolved.payload.modelBreakdown?.length) {
    sheets.push(
      buildBreakdownSheet(
        resolved.modelBreakdownTitle || '模型用量',
        resolved.payload.modelBreakdown,
        resolved.metrics,
        '未知模型'
      )
    );
  }
  if (resolved.payload.apiKeyBreakdown?.length) {
    sheets.push(
      buildBreakdownSheet(
        resolved.apiKeyBreakdownTitle || 'API Key 用量',
        resolved.payload.apiKeyBreakdown,
        resolved.metrics,
        '未知 API Key'
      )
    );
  }

  return sheets;
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function sameUsageInsightExportRange(
  a: { period: UsageCallVolumePeriod; anchorDate: Date },
  b: { period: UsageCallVolumePeriod; anchorDate: Date }
): boolean {
  if (a.period !== b.period) return false;
  if (a.period === 'billing') return true;
  return (
    a.anchorDate.getFullYear() === b.anchorDate.getFullYear() &&
    a.anchorDate.getMonth() === b.anchorDate.getMonth() &&
    a.anchorDate.getDate() === b.anchorDate.getDate()
  );
}

/** Display backend-provided breakdown labels as-is; only fill blanks. */
function formatExportBreakdownLabel(label?: string, id?: string, fallback = '未知对象') {
  const rawLabel = label?.trim();
  if (rawLabel && rawLabel !== 'unknown') return rawLabel;
  const rawID = id?.trim();
  if (rawID && rawID !== 'unknown') return rawID;
  return fallback;
}

function buildBreakdownSheet(
  title: string,
  items: UsageBreakdown[],
  metrics: readonly UsageInsightMetric[],
  labelFallback: string
): UsageInsightExportSheet {
  const header = ['名称'];
  if (metrics.includes('tokens')) header.push('Token');
  if (metrics.includes('cost')) header.push('费用(分)');
  if (metrics.includes('requests')) header.push('请求数');
  const data: UsageInsightExportCell[][] = [header];
  const sortMetric = metrics[0] ?? 'tokens';
  const sorted = sortBreakdownItems(items, sortMetric);
  for (const item of sorted) {
    const row: UsageInsightExportCell[] = [
      formatExportBreakdownLabel(item.label, item.id, labelFallback)
    ];
    if (metrics.includes('tokens')) row.push(item.totalTokens);
    if (metrics.includes('cost')) row.push(item.costCents);
    if (metrics.includes('requests')) row.push(item.requestCount);
    data.push(row);
  }
  return { sheet: title.slice(0, 31), data };
}

function platformLedgerSheets(input: UsageInsightExportBuildInput): UsageInsightExportSheet[] {
  const ledger = preparePlatformLedger(input);
  let step = ledger.next();
  while (!step.done) step = ledger.next();
  return step.value;
}

export interface UsageLedgerProgress {
  section: string;
  completed: number;
  total: number;
}

export function* preparePlatformLedger(
  input: UsageInsightExportBuildInput
): Generator<UsageLedgerProgress, UsageInsightExportSheet[]> {
  const { summary, trend, ledger } = input.payload;
  const codes = summary.costByCurrency?.map((c) => c.currency) ?? [];
  const tokens = input.metrics.includes('tokens'),
    cost = input.metrics.includes('cost'),
    requests = input.metrics.includes('requests');
  const header = [
    '对象',
    ...(tokens
      ? ['Token', '输入', '输出', '隐式命中', '显式读取', '显式创建', '缺用量证据次数']
      : []),
    ...(cost ? [...codes.map((c) => '原币金额（' + c + '）'), '未计价次数', '缺汇率次数'] : []),
    ...(requests ? ['请求数'] : [])
  ];
  function row(label: string, totals: UsageTotals): UsageInsightExportCell[] {
    return [
      label,
      ...(tokens
        ? [
            totals.totalTokens,
            totals.promptTokens,
            totals.completionTokens,
            totals.implicitCacheHitTokens,
            totals.explicitCacheReadTokens,
            totals.explicitCacheCreateTokens,
            totals.missingUsageRequestCount ?? 0
          ]
        : []),
      ...(cost
        ? [
            ...codes.map((c) => {
              const item = totals.costByCurrency?.find((x) => x.currency === c);
              return item ? originalCurrencyAmount(item) : '—';
            }),
            totals.unpricedRequestCount ?? 0,
            totals.unconvertedRequestCount ?? 0
          ]
        : []),
      ...(requests ? [totals.requestCount] : [])
    ];
  }
  const distributions = [
    [input.breakdownTitle, input.payload.breakdown],
    [input.modelBreakdownTitle, input.payload.modelBreakdown],
    [input.apiKeyBreakdownTitle, input.payload.apiKeyBreakdown]
  ] as const;
  // Only data rows count. Headings and ledger metadata are not usage records.
  const total =
    1 +
    trend.length +
    distributions.reduce((sum, [title, items]) => sum + (title && items ? items.length : 0), 0);
  const sheets: UsageInsightExportSheet[] = [
    {
      sheet: '汇总',
      data: [
        ['时间范围（含起，不含止）', ledger!.from, ledger!.to],
        ['待投递请求', ledger!.meta?.pendingDeliveryEvents ?? '未知'],
        header,
        row(input.subject.name, summary)
      ]
    }
  ];
  let completed = 1;
  function* append<T>(
    section: string,
    headings: string[],
    items: T[],
    read: (item: T) => UsageInsightExportCell[]
  ) {
    const data: UsageInsightExportCell[][] = [headings];
    sheets.push({ sheet: section, data });
    for (const [index, item] of items.entries()) {
      if (index % 1024 === 0) yield { section, completed, total };
      data.push(read(item));
      completed++;
    }
  }
  yield* append(
    '趋势',
    ['时间（上海）', ...header.slice(1), ...(requests ? ['成功', '失败', '其他结果'] : [])],
    trend,
    (point) => [
      ...row(point.bucket, point),
      ...(requests
        ? [
            point.successCount,
            point.failureCount,
            point.requestCount - point.successCount - point.failureCount
          ]
        : [])
    ]
  );
  for (const [title, items] of distributions) {
    if (title && items) yield* append(title, header, items, (item) => row(item.label, item));
  }
  yield { section: '', completed, total };
  return sheets;
}

function renderPlatformLedger(sheets: UsageInsightExportSheet[]): string {
  const table = (header: UsageInsightExportCell[], rows: UsageInsightExportCell[][]) => {
    const headings = header
      .map((cell) => `<th scope="col">${escapeHtml(String(cell))}</th>`)
      .join('');
    const body = rows
      .map(
        (row) => `<tr>${row.map((cell) => `<td>${escapeHtml(String(cell))}</td>`).join('')}</tr>`
      )
      .join('');
    return `<table class="uie-ledger-table"><thead><tr>${headings}</tr></thead><tbody>${body}</tbody></table>`;
  };
  return sheets
    .map(({ sheet, data }, index) => {
      const isSummary = index === 0;
      const [header, ...rows] = isSummary ? data.slice(2) : data;
      const metadata = isSummary
        ? data
            .slice(0, 2)
            .map(
              ([label, ...values]) =>
                `<p>${escapeHtml(String(label))} · ${values.map((value) => escapeHtml(String(value))).join(' — ')}</p>`
            )
            .join('')
        : '';
      const tables = [];
      // Each panel repeats its object or time column so wide reports remain readable in a bitmap.
      for (let offset = 1; offset < header!.length; offset += 4) {
        const slice = (row: UsageInsightExportCell[]) => [
          row[0]!,
          ...row.slice(offset, offset + 4)
        ];
        tables.push(table(slice(header!), rows.map(slice)));
      }
      return `<section class="uie-export-chapter"><h2>${escapeHtml(sheet)}</h2>${metadata}${tables.join('')}</section>`;
    })
    .join('');
}

function resolveExportBuildInput(
  input: UsageInsightExportBuildInput
): UsageInsightExportBuildInput {
  if (input.payload.ledger) return input;
  return {
    ...input,
    payload: {
      ...input.payload,
      summary: resolveUsageInsightExportSummary(input.payload)
    }
  };
}

function aggregateTrendSummary(trend: UsageTrendPoint[]): UsageInsightSummary {
  return trend.reduce<UsageInsightSummary>(
    (summary, point) => {
      const cache = sumCacheTokenBuckets(summary, point);
      return {
        requestCount: summary.requestCount + point.requestCount,
        promptTokens: summary.promptTokens + point.promptTokens,
        completionTokens: summary.completionTokens + point.completionTokens,
        totalTokens: summary.totalTokens + point.totalTokens,
        ...cache,
        costCents: summary.costCents + point.costCents,
        successCount: (summary.successCount ?? 0) + point.successCount,
        failureCount: (summary.failureCount ?? 0) + point.failureCount
      };
    },
    {
      requestCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      ...EMPTY_CACHE_TOKEN_BUCKETS,
      costCents: 0,
      successCount: 0,
      failureCount: 0
    }
  );
}

function formatUsageScope(scope: UsageInsightSubject['scope']) {
  if (scope === 'self') return '本账号';
  if (scope === 'member') return '成员范围';
  if (scope === 'team') return '团队范围';
  if (scope === 'tenant') return '租户范围';
  return '全局范围';
}

function formatRequestCount(value: number) {
  return `${value.toLocaleString(interfaceLocale())} 次`;
}

function metricCardValues(
  metric: UsageInsightMetric,
  summary: UsageInsightSummary,
  scope: UsageInsightSubject['scope']
) {
  const scopeLabel = formatUsageScope(scope);
  if (metric === 'tokens') {
    const cache = resolveCacheTokenBuckets(summary);
    const cacheItems = CACHE_TOKEN_SERIES.filter((series) => cache[series.key] > 0)
      .map(
        (series) =>
          `<div class="uie-export-breakdown-item"><em>${escapeHtml(
            series.label
          )}</em><b>${escapeHtml(formatTokens(cache[series.key]))}</b></div>`
      )
      .join('');
    const cacheCaption = formatCacheTokenCaption(summary, formatTokens);
    return {
      label: METRIC_LABELS.tokens,
      valueText: formatTokens(summary.totalTokens),
      detailHtml: `
        <div class="uie-export-breakdown uie-export-breakdown-inline">
          <div class="uie-export-breakdown-item"><em>输入</em><b>${escapeHtml(
            formatTokens(summary.promptTokens)
          )}</b></div>
          <div class="uie-export-breakdown-item"><em>输出</em><b>${escapeHtml(
            formatTokens(summary.completionTokens)
          )}</b></div>
          ${cacheItems}
        </div>`,
      detailText: `输入 ${formatTokens(summary.promptTokens)} / 输出 ${formatTokens(
        summary.completionTokens
      )}${cacheCaption ? ` / ${cacheCaption}` : ''}`,
      accent: '#2f6bff',
      soft: '#e8f0ff',
      softer: '#f5f8ff'
    };
  }
  if (metric === 'cost') {
    return {
      label: METRIC_LABELS.cost,
      valueText: formatCostByCurrency(summary.costByCurrency, summary.costCents),
      detailHtml: `<div class="uie-export-card-detail">${escapeHtml(`按${scopeLabel}调用估算`)}</div>`,
      detailText: `按${scopeLabel}调用估算`,
      accent: '#722ed1',
      soft: '#f3eaff',
      softer: '#faf7ff'
    };
  }
  const hasRequestOutcome =
    typeof summary.successCount === 'number' || typeof summary.failureCount === 'number';
  const success = summary.successCount ?? 0;
  const failure = summary.failureCount ?? 0;
  return {
    label: METRIC_LABELS.requests,
    valueText: formatRequestCount(summary.requestCount),
    detailHtml: hasRequestOutcome
      ? `
        <div class="uie-export-breakdown uie-export-breakdown-split">
          <div class="uie-export-breakdown-item uie-export-breakdown-success"><em>成功</em><b>${escapeHtml(
            formatRequestCount(success)
          )}</b></div>
          <div class="uie-export-breakdown-item uie-export-breakdown-danger"><em>失败</em><b>${escapeHtml(
            formatRequestCount(failure)
          )}</b></div>
        </div>`
      : `<div class="uie-export-card-detail">${escapeHtml(`按${scopeLabel}累计`)}</div>`,
    detailText: hasRequestOutcome
      ? `成功 ${formatRequestCount(success)} / 失败 ${formatRequestCount(failure)}`
      : `按${scopeLabel}累计`,
    accent: '#13c2c2',
    soft: '#e7f9f9',
    softer: '#f5fcfc'
  };
}

function renderMetricSection(
  metric: UsageInsightMetric,
  input: UsageInsightExportBuildInput,
  dimension: ReturnType<typeof usageCallVolumeDimension>
): string {
  const card = metricCardValues(metric, input.payload.summary, input.subject.scope);
  const spark = renderSparkBars(metric, input.payload.trend, dimension);
  const agentTitle = input.breakdownTitle || '智能体分布';
  const modelTitle = input.modelBreakdownTitle || '模型用量';
  const apiKeyTitle = input.apiKeyBreakdownTitle || 'API Key 用量';
  const agentDist = input.payload.breakdown?.length
    ? renderBreakdownChart(agentTitle, input.payload.breakdown, metric, '未知智能体', card.accent)
    : '';
  const modelDist = input.payload.modelBreakdown?.length
    ? renderBreakdownChart(
        modelTitle,
        input.payload.modelBreakdown,
        metric,
        '未知模型',
        card.accent
      )
    : '';
  const apiKeyDist = input.payload.apiKeyBreakdown?.length
    ? renderBreakdownChart(
        apiKeyTitle,
        input.payload.apiKeyBreakdown,
        metric,
        '未知 API Key',
        card.accent
      )
    : '';
  return `
    <section class="uie-export-chapter" style="--uie-accent:${card.accent};--uie-soft:${card.soft};--uie-softer:${card.softer}">
      <h2 class="uie-export-chapter-title">${escapeHtml(card.label)}</h2>

      <div class="uie-export-panel uie-export-panel-metric">
        <h3 class="uie-export-panel-title">用量卡片</h3>
        <div class="uie-export-card">
          <div class="uie-export-card-value">${escapeHtml(card.valueText)}</div>
          ${card.detailHtml}
        </div>
      </div>

      <div class="uie-export-panel">
        <h3 class="uie-export-panel-title">用量趋势</h3>
        <div class="uie-export-chart">${spark}</div>
      </div>

      ${agentDist}
      ${modelDist}
      ${apiKeyDist}
    </section>`;
}

function breakdownMetricValue(item: UsageBreakdown, metric: UsageInsightMetric) {
  if (metric === 'tokens') return item.totalTokens;
  if (metric === 'cost') return item.costCents;
  return item.requestCount;
}

function sortBreakdownItems(items: UsageBreakdown[], metric: UsageInsightMetric) {
  return items
    .filter((item) => breakdownMetricValue(item, metric) > 0)
    .slice()
    .sort((a, b) => breakdownMetricValue(b, metric) - breakdownMetricValue(a, metric))
    .slice(0, 6);
}

function formatBreakdownAxisValue(value: number, metric: UsageInsightMetric) {
  if (metric === 'tokens') return formatTokens(value);
  if (metric === 'cost') return formatCost(value);
  return formatRequestCount(value);
}

function truncateExportLabel(label: string, max = 14) {
  if (label.length <= max) return label;
  return `${label.slice(0, max - 1)}…`;
}

function renderBreakdownChart(
  title: string,
  items: UsageBreakdown[],
  metric: UsageInsightMetric,
  labelFallback: string,
  accent: string
): string {
  const chartItems = sortBreakdownItems(items, metric).map((item) => ({
    id: item.id,
    label: formatExportBreakdownLabel(item.label, item.id, labelFallback),
    value: breakdownMetricValue(item, metric)
  }));
  const chartLabels = chartItems.map((item) => item.label);

  if (chartItems.length === 0) {
    return `
      <div class="uie-export-panel">
        <h3 class="uie-export-panel-title">${escapeHtml(title)}</h3>
        <div class="uie-export-empty">暂无分布数据</div>
      </div>`;
  }

  const max = Math.max(...chartItems.map((item) => item.value), 1);
  const niceMax = niceAxisMax(max);
  const rowHeight = 36;
  const plotHeight = chartItems.length * rowHeight;
  const margin = { top: 8, right: 72, bottom: 28, left: 120 };
  const plotWidth = 640;
  const width = plotWidth + margin.left + margin.right;
  const height = plotHeight + margin.top + margin.bottom;
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => niceMax * ratio);

  const grid = xTicks
    .map((tick) => {
      const x = margin.left + (tick / niceMax) * plotWidth;
      return `<line x1="${x}" y1="${margin.top}" x2="${x}" y2="${
        margin.top + plotHeight
      }" stroke="#e2e8f0" stroke-width="1" />
        <text x="${x}" y="${
          margin.top + plotHeight + 16
        }" text-anchor="middle" fill="#64748b" font-size="10">${escapeHtml(
          formatBreakdownAxisValue(tick, metric)
        )}</text>`;
    })
    .join('');

  const bars = chartItems
    .map((item, index) => {
      const y = margin.top + index * rowHeight + 8;
      const barW = Math.max(item.value > 0 ? 4 : 0, (item.value / niceMax) * plotWidth);
      const labelY = y + 14;
      const label = chartLabels[index] ?? item.label;
      return `
        <text x="${margin.left - 10}" y="${labelY}" text-anchor="end" fill="#0f172a" font-size="12">${escapeHtml(
          truncateExportLabel(label)
        )}</text>
        <rect x="${margin.left}" y="${y}" width="${barW}" height="18" rx="9" fill="${accent}" />
        <text x="${margin.left + barW + 8}" y="${labelY}" fill="#0f172a" font-size="12">${escapeHtml(
          formatBreakdownAxisValue(item.value, metric)
        )}</text>`;
    })
    .join('');

  return `
    <div class="uie-export-panel">
      <h3 class="uie-export-panel-title">${escapeHtml(title)}</h3>
      <div class="uie-export-chart">
        <svg class="uie-export-spark" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="${escapeHtml(
          title
        )}">
          ${grid}
          ${bars}
        </svg>
      </div>
    </div>`;
}

function renderSparkBars(
  metric: UsageInsightMetric,
  trend: UsageTrendPoint[],
  dimension: ReturnType<typeof usageCallVolumeDimension>
): string {
  if (!trend.length) {
    return '<div class="uie-export-empty">暂无趋势数据</div>';
  }

  const values = trend.map((point) => {
    if (metric === 'tokens') {
      const cache = resolveCacheTokenBuckets(point);
      return {
        label: formatUsageCallVolumeBucket(point.bucket, dimension),
        segments: [
          { value: point.promptTokens, color: '#c4b5fd', name: '输入' },
          { value: point.completionTokens, color: '#7c3aed', name: '输出' },
          ...CACHE_TOKEN_SERIES.map((series) => ({
            value: cache[series.key],
            color: series.color,
            name: series.label
          }))
        ]
      };
    }
    if (metric === 'requests') {
      return {
        label: formatUsageCallVolumeBucket(point.bucket, dimension),
        segments: [
          { value: point.failureCount, color: '#dc2626', name: '失败' },
          { value: point.successCount, color: '#13c2c2', name: '成功' }
        ]
      };
    }
    return {
      label: formatUsageCallVolumeBucket(point.bucket, dimension),
      segments: [{ value: point.costCents, color: '#722ed1', name: '费用' }]
    };
  });

  const max = Math.max(
    ...values.map((item) => item.segments.reduce((sum, segment) => sum + segment.value, 0)),
    1
  );
  const niceMax = niceAxisMax(max);
  const plotWidth = Math.max(640, values.length * 22);
  const plotHeight = 168;
  const margin = { top: 18, right: 16, bottom: 36, left: 52 };
  const width = plotWidth + margin.left + margin.right;
  const height = plotHeight + margin.top + margin.bottom;
  const gap = 4;
  const barWidth = Math.max(6, (plotWidth - gap * (values.length + 1)) / values.length);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => niceMax * ratio);

  const grid = yTicks
    .map((tick) => {
      const y = margin.top + plotHeight - (tick / niceMax) * plotHeight;
      return `<line x1="${margin.left}" y1="${y}" x2="${margin.left + plotWidth}" y2="${y}" stroke="#e2e8f0" stroke-width="1" />
        <text x="${margin.left - 8}" y="${y + 3}" text-anchor="end" fill="#64748b" font-size="10">${escapeHtml(
          formatExportAxisValue(tick, metric)
        )}</text>`;
    })
    .join('');

  const axis = `
    <line x1="${margin.left}" y1="${margin.top}" x2="${margin.left}" y2="${
      margin.top + plotHeight
    }" stroke="#94a3b8" stroke-width="1" />
    <line x1="${margin.left}" y1="${margin.top + plotHeight}" x2="${
      margin.left + plotWidth
    }" y2="${margin.top + plotHeight}" stroke="#94a3b8" stroke-width="1" />`;

  const bars = values
    .map((item, index) => {
      const x = margin.left + gap + index * (barWidth + gap);
      let y = margin.top + plotHeight;
      const segments = item.segments
        .map((segment) => {
          const h = Math.max(segment.value > 0 ? 2 : 0, (segment.value / niceMax) * plotHeight);
          y -= h;
          if (h <= 0) return '';
          return `<rect x="${x}" y="${y}" width="${barWidth}" height="${h}" fill="${segment.color}" rx="2" />`;
        })
        .join('');
      return segments;
    })
    .join('');

  const labelStep = Math.max(1, Math.ceil(values.length / 8));
  const labels = values
    .map((item, index) => {
      if (index % labelStep !== 0 && index !== values.length - 1) return '';
      const x = margin.left + gap + index * (barWidth + gap) + barWidth / 2;
      return `<text x="${x}" y="${
        margin.top + plotHeight + 16
      }" text-anchor="middle" fill="#64748b" font-size="10">${escapeHtml(item.label)}</text>`;
    })
    .join('');

  const legendItems = values[0]?.segments ?? [];
  const legend = legendItems
    .map((item, index) => {
      const x = margin.left + index * 72;
      return `<g transform="translate(${x}, 4)">
        <rect width="10" height="10" rx="2" fill="${item.color}" />
        <text x="14" y="9" fill="#64748b" font-size="11">${escapeHtml(item.name)}</text>
      </g>`;
    })
    .join('');

  return `<svg class="uie-export-spark" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="趋势图">
    ${legend}
    ${grid}
    ${axis}
    ${bars}
    ${labels}
  </svg>`;
}

function niceAxisMax(value: number) {
  if (value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  const normalized = value / base;
  const nice = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return nice * base;
}

function formatExportAxisValue(value: number, metric: UsageInsightMetric) {
  if (metric === 'cost') {
    if (value >= 1_000_000) return `￥${(value / 1_000_000).toFixed(1)}万`;
    return `￥${Math.round(value / 100).toLocaleString(interfaceLocale())}`;
  }
  if (value >= 10000) return `${(value / 10000).toFixed(1)}万`;
  return value.toLocaleString(interfaceLocale());
}

function exportHtmlStyles(): string {
  return `
    .uie-export-root, .uie-export-root * { box-sizing: border-box; }
    .uie-export-root {
      margin: 0;
      background: #f8fafc;
      color: #0f172a;
      font-family: "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .uie-export-root {
      position: relative;
      width: 960px;
      margin: 0 auto;
      padding: 28px;
      overflow: hidden;
      background: #ffffff;
    }
    .uie-ledger-table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      font-variant-numeric: tabular-nums;
    }
    .uie-ledger-table th, .uie-ledger-table td {
      border-bottom: 1px solid #e2e8f0;
      text-align: right;
      vertical-align: top;
      padding: 7px 10px;
      overflow-wrap: anywhere;
    }
    .uie-ledger-table th { background: #f8fafc; }
    .uie-ledger-table th:first-child, .uie-ledger-table td:first-child { width: 26%; text-align: left; }
    .uie-export-watermark {
      position: absolute;
      inset: 0;
      z-index: 20;
      pointer-events: none;
      overflow: hidden;
    }
    .uie-export-watermark-tile {
      position: absolute;
      color: rgba(15, 23, 42, 0.1);
      font-size: 15px;
      font-weight: 700;
      line-height: 1.45;
      letter-spacing: 0.04em;
      white-space: nowrap;
      text-align: center;
      transform: rotate(-28deg);
      user-select: none;
    }
    .uie-export-header,
    .uie-export-chapter {
      position: relative;
      z-index: 1;
    }
    .uie-export-header {
      margin-bottom: 24px;
      padding-bottom: 18px;
      border-bottom: 1px solid #e2e8f0;
    }
    .uie-export-header h1 {
      margin: 0;
      font-size: 28px;
      line-height: 1.2;
    }
    .uie-export-team {
      margin: 8px 0 0;
      color: #475569;
      font-size: 14px;
      font-weight: 600;
    }
    .uie-export-meta {
      margin: 8px 0 0;
      color: #334155;
      font-size: 14px;
    }
    .uie-export-chapter {
      display: grid;
      gap: 14px;
      margin-bottom: 28px;
    }
    .uie-export-chapter-title {
      margin: 0;
      color: var(--uie-accent, #3264d6);
      font-size: 18px;
      font-weight: 820;
      letter-spacing: 0.01em;
    }
    .uie-export-panel {
      display: grid;
      gap: 12px;
      min-width: 0;
      padding: 16px 18px;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03);
    }
    .uie-export-panel-metric {
      background: linear-gradient(
        135deg,
        var(--uie-soft, #f8fafc) 0%,
        var(--uie-softer, #ffffff) 58%,
        #ffffff 100%
      );
      border-color: color-mix(in srgb, var(--uie-accent, #3264d6) 28%, #e2e8f0);
      box-shadow:
        inset 4px 0 0 var(--uie-accent, #3264d6),
        0 1px 2px rgba(15, 23, 42, 0.03);
    }
    .uie-export-panel-title {
      margin: 0;
      color: #0f172a;
      font-size: 14px;
      font-weight: 800;
    }
    .uie-export-card-value {
      color: var(--uie-accent, #3264d6);
      font-size: 34px;
      font-weight: 820;
      letter-spacing: -0.02em;
      line-height: 1.05;
    }
    .uie-export-card-detail {
      margin-top: 12px;
      color: #64748b;
      font-size: 12px;
      line-height: 1.45;
    }
    .uie-export-breakdown {
      display: grid;
      margin-top: 12px;
      min-width: 0;
    }
    .uie-export-breakdown-inline {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .uie-export-breakdown-split {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .uie-export-breakdown-item {
      display: grid;
      gap: 4px;
      min-width: 0;
      padding-right: 12px;
      color: #64748b;
      font-size: 12px;
      line-height: 1.3;
    }
    .uie-export-breakdown-item + .uie-export-breakdown-item {
      padding-left: 12px;
      border-left: 1px solid #e2e8f0;
    }
    .uie-export-breakdown-item em {
      font-style: normal;
      font-weight: 640;
    }
    .uie-export-breakdown-item b {
      color: #0f172a;
      font-size: 14px;
      font-weight: 780;
    }
    .uie-export-breakdown-success b { color: #13c2c2; }
    .uie-export-breakdown-danger b { color: #dc2626; }
    .uie-export-empty {
      padding: 28px;
      color: #94a3b8;
      text-align: center;
      background: #f8fafc;
      border-radius: 12px;
    }
    .uie-export-chart {
      min-width: 0;
    }
    .uie-export-spark {
      display: block;
      width: 100%;
      height: auto;
      overflow: visible;
    }
  `;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return char;
    }
  });
}

function startOfLocalWeek(date: Date) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = next.getDay();
  const offset = day === 0 ? -6 : 1 - day;
  next.setDate(next.getDate() + offset);
  return next;
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}
