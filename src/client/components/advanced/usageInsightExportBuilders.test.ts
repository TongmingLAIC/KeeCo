import { describe, expect, it } from 'vitest';
import {
  buildUsageInsightExportExcel,
  buildUsageInsightExportFilename,
  buildUsageInsightExportHtml,
  buildUsageInsightExportSheets,
  countUsageInsightExportHtmlSections,
  formatUsageInsightExportPeriodCaption,
  formatUsageInsightExportTimestamp,
  formatUsageInsightSubjectTeam,
  preparePlatformLedger,
  resolveUsageInsightExportSummary,
  sameUsageInsightExportRange,
  usageInsightExportFetchingDetail,
  usageInsightExportOnDemandHint,
  usageInsightExportPhaseLabel
} from './usageInsightExportBuilders';

const samplePayload = {
  summary: {
    requestCount: 999,
    promptTokens: 9999,
    completionTokens: 9999,
    totalTokens: 77777777,
    cachedTokens: 999,
    implicitCacheHitTokens: 700,
    explicitCacheReadTokens: 200,
    explicitCacheCreateTokens: 99,
    costCents: 9999,
    successCount: 9,
    failureCount: 9
  },
  trend: [
    {
      bucket: '2026-07-09T10:00:00.000Z',
      requestCount: 5,
      promptTokens: 1200,
      completionTokens: 1800,
      totalTokens: 3000,
      cachedTokens: 120,
      implicitCacheHitTokens: 90,
      explicitCacheReadTokens: 20,
      explicitCacheCreateTokens: 10,
      costCents: 300,
      successCount: 4,
      failureCount: 1
    }
  ],
  breakdown: [
    {
      id: 'a',
      label: '智能体A',
      requestCount: 3,
      promptTokens: 800,
      completionTokens: 1200,
      totalTokens: 2000,
      cachedTokens: 0,
      implicitCacheHitTokens: 0,
      explicitCacheReadTokens: 0,
      explicitCacheCreateTokens: 0,
      costCents: 200
    }
  ],
  modelBreakdown: [
    {
      id: 'm',
      label: 'unknown',
      requestCount: 5,
      promptTokens: 1200,
      completionTokens: 1800,
      totalTokens: 3000,
      cachedTokens: 120,
      implicitCacheHitTokens: 90,
      explicitCacheReadTokens: 20,
      explicitCacheCreateTokens: 10,
      costCents: 300
    }
  ]
};

describe('usageInsightExportBuilders', () => {
  it('formats period captions and filenames', () => {
    const anchor = new Date(2026, 6, 9);
    expect(formatUsageInsightExportPeriodCaption('day', anchor)).toContain('自然日');
    expect(formatUsageInsightExportPeriodCaption('month', anchor)).toContain('自然月');
    expect(
      formatUsageInsightExportPeriodCaption('billing', anchor, {
        cycleDay: 6,
        key: '2026-08',
        start: '2026-08-06T00:00:00+08:00',
        end: '2026-09-06T00:00:00+08:00'
      })
    ).toBe('最近结算周期 · 2026-08-06 ～ 2026-09-05');
    expect(
      buildUsageInsightExportFilename('张小明', 'month', anchor, ['tokens', 'cost'], 'png')
    ).toMatch(/^用量洞察_张小明_.*Token用量-费用\.png$/);
  });

  it('counts one top-level section per selected metric', () => {
    expect(countUsageInsightExportHtmlSections(['tokens'], samplePayload)).toBe(1);
    expect(countUsageInsightExportHtmlSections(['tokens', 'cost'], samplePayload)).toBe(2);
    expect(
      countUsageInsightExportHtmlSections(['tokens'], {
        ...samplePayload,
        breakdown: undefined,
        modelBreakdown: undefined
      })
    ).toBe(1);
  });

  it('keeps export html style aligned and respects selected metrics/range', () => {
    const exportedAt = new Date(2026, 6, 9, 12, 34, 0);
    const html = buildUsageInsightExportHtml({
      brandName: '星河智能平台',
      subject: {
        scope: 'self',
        type: 'user',
        name: '周鹏',
        path: 'KeeCo / 平台研发'
      },
      period: 'month',
      anchorDate: new Date(2026, 6, 9),
      metrics: ['tokens', 'cost'],
      payload: samplePayload,
      exportedAt
    });
    expect(html).toContain('周鹏');
    expect(html).toContain('KeeCo / 平台研发');
    expect(html).toContain('自然月 · 2026-7');
    expect(html).not.toContain('uie-export-kicker');
    expect(html).not.toContain('>用量洞察<');
    expect(html).toContain('星河智能平台');
    expect(html).not.toContain('KeeCo AI Platform');
    expect(html).toContain(formatUsageInsightExportTimestamp(exportedAt));
    expect(html).toContain('uie-export-watermark');
    expect(html).not.toContain('按所选时间范围按需查询后生成');
    expect(html).not.toContain('请勿在导出过程中刷新页面');
    // 有趋势时按所选范围趋势聚合（summary 诱饵值不得泄漏）
    expect(html).toContain('3,000');
    expect(html).not.toContain('77777777');
    expect(html).not.toContain('7,777.78万');
    expect(html).toContain('隐式缓存命中');
    expect(html).toContain('显式缓存读取');
    expect(html).toContain('显式缓存创建');
    expect(html).toContain('Token 用量');
    expect(html).toContain('用量卡片');
    expect(html).toContain('用量趋势');
    expect(html).toContain('智能体分布');
    expect(html).toContain('模型用量');
    expect(html).toContain('费用');
    expect(html).toContain('按本账号调用估算');
    expect(html).toContain('uie-export-breakdown-inline');
    expect(html).toContain('智能体A');
    expect(html).toContain('m');
    // 分布与趋势均以带坐标的 SVG 图表呈现
    expect(html).toMatch(/text-anchor="end"/);
    expect(html).toMatch(/text-anchor="middle"/);
    expect((html.match(/<rect /g) ?? []).length).toBeGreaterThan(2);
    expect(html).toContain('aria-label="智能体分布"');
    expect(html).toContain('aria-label="模型用量"');
    expect(html).not.toContain('请求数');
  });

  it('builds stable workbook sheets and a browser XLSX blob', async () => {
    const input = {
      brandName: '星河智能平台',
      subject: {
        scope: 'self' as const,
        type: 'user' as const,
        name: '周鹏',
        path: 'KeeCo / 平台研发'
      },
      period: 'month' as const,
      anchorDate: new Date(2026, 6, 9),
      metrics: ['tokens', 'cost'] as const,
      payload: samplePayload
    };

    const sheets = buildUsageInsightExportSheets(input);
    expect(sheets.map((sheet) => sheet.sheet)).toEqual(['汇总', '趋势', '智能体分布', '模型用量']);
    expect(sheets[0]?.data).toContainEqual(['对象', '周鹏']);
    expect(sheets[0]?.data).toContainEqual(['团队', 'KeeCo / 平台研发']);
    expect(sheets[1]?.data[0]).toEqual([
      '时间',
      'Token总量',
      '输入',
      '输出',
      '隐式缓存命中',
      '显式缓存读取',
      '显式缓存创建',
      '费用(分)'
    ]);
    expect(sheets[1]?.data[1]).toContain(3000);
    expect(sheets[2]?.data).toContainEqual(['智能体A', 2000, 200]);
    expect(sheets[3]?.data).toContainEqual(['m', 3000, 300]);

    const blob = await buildUsageInsightExportExcel(input);
    expect(blob.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(blob.size).toBeGreaterThan(500);
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()).slice(0, 2))).toEqual([0x50, 0x4b]);
  });

  it('counts only prepared ledger records, including only requested breakdowns', () => {
    const input = {
      brandName: 'KeeCo',
      subject: { scope: 'platform' as const, type: 'platform' as const, name: '全平台' },
      period: 'month' as const,
      anchorDate: new Date(2026, 6, 9),
      metrics: ['tokens'] as const,
      breakdownTitle: '企业分布',
      payload: {
        ...samplePayload,
        ledger: { from: '2026-07-01', to: '2026-08-01' }
      }
    };
    const ledger = preparePlatformLedger(input);
    expect(ledger.next().value).toEqual({ section: '趋势', completed: 1, total: 3 });
    expect(ledger.next().value).toEqual({ section: '企业分布', completed: 2, total: 3 });
    expect(ledger.next().value).toMatchObject({ completed: 3, total: 3 });
    expect(ledger.next().value).toEqual(buildUsageInsightExportSheets(input));
  });

  it('formats subject team path for export header', () => {
    expect(
      formatUsageInsightSubjectTeam({ scope: 'self', type: 'user', name: 'A', path: '团队甲' })
    ).toBe('团队甲');
    expect(
      formatUsageInsightSubjectTeam({
        scope: 'self',
        type: 'user',
        name: 'A',
        path: ['一级', '二级']
      })
    ).toBe('一级 / 二级');
    expect(formatUsageInsightSubjectTeam({ scope: 'self', type: 'user', name: 'A' })).toBeNull();
  });

  it('resolves summary from trend when available', () => {
    const summary = resolveUsageInsightExportSummary(samplePayload);
    expect(summary.totalTokens).toBe(3000);
    expect(summary.requestCount).toBe(5);
    expect(summary.successCount).toBe(4);
  });

  it('compares export ranges by local calendar day', () => {
    const a = new Date(2026, 6, 9, 8, 0, 0);
    const b = new Date(2026, 6, 9, 20, 0, 0);
    const c = new Date(2026, 6, 10, 8, 0, 0);
    expect(
      sameUsageInsightExportRange(
        { period: 'day', anchorDate: a },
        { period: 'day', anchorDate: b }
      )
    ).toBe(true);
    expect(
      sameUsageInsightExportRange(
        { period: 'day', anchorDate: a },
        { period: 'day', anchorDate: c }
      )
    ).toBe(false);
    expect(
      sameUsageInsightExportRange(
        { period: 'day', anchorDate: a },
        { period: 'month', anchorDate: a }
      )
    ).toBe(false);
  });

  it('explains on-demand fetch wait in phase and hint copy', () => {
    expect(usageInsightExportPhaseLabel('fetching', 'png')).toContain('按需查询');
    expect(usageInsightExportOnDemandHint(true)).toContain('所选时间范围');
    expect(usageInsightExportOnDemandHint(false)).toContain('当前已加载的数据');
    expect(usageInsightExportFetchingDetail()).toContain('正在读取所选时间范围');
  });
});
