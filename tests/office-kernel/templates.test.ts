import { expect, test } from 'vitest';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import { composeDeck } from '../../packages/office-kernel/src/compose.js';
import {
  DECK_THEMES,
  SLIDE_LAYOUTS,
  themedSlideXml,
  themePaletteHex,
  type DeckTheme
} from '../../packages/office-kernel/src/templates.js';
import { displayList, renderSvg } from '../../packages/office-kernel/src/render.js';
import { testHost } from './host.js';

// The theme loop ports the legacy per-theme matrix case (native layouts keep
// text, notes and editable styles). The legacy CLI compose roundtrip inside
// this case is excluded — it belongs to the host adapter.
const LAYOUT_BULLETS: Record<string, string[]> = {
  cover: ['主持人持续推进', '智能体按能力分工', '交付附带可核验证据'],
  hero: ['战略聚焦', '增长路径', '组织协同'],
  agenda: ['市场判断', '目标拆解', '行动计划', '风险控制'],
  bullets: ['主持人持续推进', '智能体按能力分工', '交付附带可核验证据'],
  columns: ['主持人持续推进', '智能体按能力分工'],
  comparison: ['方案 A 优势', '方案 A 风险', '方案 B 优势', '方案 B 风险'],
  'case-study': ['输入与资料', '拟定答复'],
  branch: ['材料齐全吗', '缺件', '可审'],
  canvas: [],
  figure: ['处理时长目标，尚未测量。'],
  swimlane: ['客户\n申请退款', '客服\n审核材料', '客户\n补交照片'],
  exhibit: ['图文证据'],
  architecture: ['产品入口', '任务编排', '工具执行'],
  pipeline: ['接收材料', '核对信息', '交付回复'],
  cycle: ['记录', '复核', '改进'],
  decision: ['拟定计划', '依据', '核验'],
  steps: ['准备', '核对', '确认', '签字'],
  timeline: ['立项', '验证', '扩展', '交付'],
  metrics: ['收入 | 120 万', '增长 | 32%', '客户 | 86'],
  matrix: ['高价值机会', '重点风险', '快速收益', '长期能力'],
  dashboard: ['收入 | 120 万', '增长 | 32%', '客户 | 86', '满意度 | 94%', '关键指标保持向好'],
  section: ['02'],
  quote: ['项目组全体'],
  table: ['季度 | 销售额 | 增长率', 'Q1 | 120万 | 12%'],
  picture: ['配图说明'],
  data: ['收入 | 120 万'],
  end: ['期待反馈']
};

test.each([
  {
    layout: 'agenda',
    bullets: [
      '01  什么是 AgentOS —— 定义、定位与传统 OS 对比',
      '02  核心概念 —— 关键术语与 Agent 生命周期',
      '03  系统架构 —— 分层架构与核心组件',
      '04  工具与能力 —— 工具编排、接入与权限',
      '05  记忆与上下文 —— 记忆层级与窗口管理',
      '06  多 Agent 协作 —— 协作模式与通信',
      '07  安全与治理 —— 权限、审计与人类监督',
      '08  趋势与展望 —— 标准化协议与生态发展'
    ]
  },
  { layout: 'bullets', bullets: Array.from({ length: 8 }, (_, i) => `短要点 ${i + 1}`) },
  { layout: 'columns', bullets: Array.from({ length: 8 }, (_, i) => `分栏要点 ${i + 1}`) },
  { layout: 'end', bullets: ['谢谢观看', '欢迎讨论'] },
  { layout: 'section', bullets: ['智能体运行环境与资源治理'] },
  { layout: 'metrics', bullets: ['预算 | 120 | 万元', '成本'] },
  { layout: 'dashboard', bullets: ['预算 | 120 | 万元', '成本'] },
  {
    layout: 'bullets',
    bullets: [
      'An English paragraph that exceeds the old ninety-character threshold but fits within the actual full-width text box.'
    ]
  }
] as const)('$layout retains all supplied content using actual geometry', ({ layout, bullets }) => {
  const opened = openDocument(createPresentation('原文'), testHost);
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'insertSlide',
        clientRef: 'page',
        title: '内容',
        layout,
        theme: 'tech',
        bullets: [...bullets]
      }
    ],
    testHost,
    { singleSlide: true }
  );
  const next = openDocument(candidate.output, testHost);
  expect(next.model.slides).toHaveLength(2);
  const slide = next.model.slides[1]!;
  const text = slide.elements.map((element) => element.text).join('\n');
  for (const bullet of bullets)
    for (const fragment of bullet.split('|').map((value) => value.trim()))
      expect(text).toContain(fragment);
  const list = displayList(next.model, slide.slideId, next.parts);
  expect(list.items.filter((item) => item.overflow)).toEqual([]);
});

test('measured card overflow remains atomic in single-page mode and does not truncate', () => {
  const opened = openDocument(createPresentation('原文'), testHost);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'insertSlide',
          clientRef: 'page',
          layout: 'matrix',
          bullets: Array.from({ length: 300 }, (_, i) => `完整内容${i}`)
        }
      ],
      testHost,
      { singleSlide: true }
    )
  ).toThrow(/matrix.*300.*正文区域/);
  expect(opened.model.slides).toHaveLength(1);
});

test('a table rejects a cell that would overflow even below the former character limit', () => {
  const opened = openDocument(createPresentation('原文'), testHost);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'insertSlide',
          clientRef: 'table',
          layout: 'table',
          bullets: [
            '列一 | 列二 | 列三 | 列四',
            `${'完整内容'.repeat(12)} | 乙 | 丙 | 丁`,
            '甲 | 乙 | 丙 | 丁',
            '甲 | 乙 | 丙 | 丁',
            '甲 | 乙 | 丙 | 丁'
          ]
        }
      ],
      testHost,
      { singleSlide: true }
    )
  ).toThrow(/table.*第 2 行、第 1 列.*文档未保存/);
  expect(opened.model.slides).toHaveLength(1);
});

test('an oversized agenda is paginated only by bulk insertion and preserves reading order', () => {
  const opened = openDocument(createPresentation('原文'), testHost);
  const bullets = Array.from({ length: 24 }, (_, i) =>
    i < 12 ? `目录项 ${i + 1}` : `目录项 ${i + 1}：${'保留完整的章节说明'.repeat(5)}`
  );
  const command = {
    type: 'insertSlide' as const,
    clientRef: 'agenda',
    title: '目录',
    layout: 'agenda' as const,
    bullets
  };
  expect(() => applyCommands(opened, [command], testHost, { singleSlide: true })).toThrow(
    /agenda.*24.*放不下/
  );
  const candidate = applyCommands(opened, [command], testHost);
  expect(candidate.model.slides.length).toBeGreaterThan(2);
  const text = candidate.model.slides
    .slice(1)
    .flatMap((slide) =>
      slide.elements
        .filter((element) => element.name.startsWith('Body'))
        .map((element) => element.text)
    );
  expect(text).toEqual(bullets);
});

const legacyLayouts = SLIDE_LAYOUTS.filter((layout) => layout !== 'exhibit');
test('requires native media placeholders for a mixed image and chart layout', () => {
  expect(() => themedSlideXml('图文证据', [], 'business', 'exhibit')).toThrow(/图片与图表占位符/);
});
test.each(Object.keys(DECK_THEMES) as DeckTheme[])(
  '%s: native layouts retain text, notes and editable styles',
  (theme) => {
    const source = createPresentation('旧封面', theme);
    const opened = openDocument(source, testHost);
    const original = source.slice();
    const plan = {
      title: '模板验收',
      theme,
      designMode: 'newTheme' as const,
      replaceExisting: true,
      slides: legacyLayouts.map((layout, index) => ({
        clientRef: `p${index}`,
        title: `${layout} 标题 < & >`,
        layout,
        bullets: LAYOUT_BULLETS[layout]!,
        notes: `备注 ${index}`
      }))
    };
    const candidate = applyCommands(
      opened,
      composeDeck(
        plan,
        undefined,
        opened.model.slides.map((slide) => slide.slideId)
      ),
      testHost
    );
    const next = openDocument(candidate.output, testHost);
    const view = inspectDocument(next);
    expect(view.slides.length).toBe(legacyLayouts.length); // no extra blank create cover
    expect([...source]).toEqual([...original]); // replacement must not mutate the prior version
    expect(candidate.certificate.f2).toBe('pass');
    expect(candidate.certificate.f3).toBe('notRun');
    view.slides.forEach((slide, index) => {
      const layout = legacyLayouts[index]!;
      expect(slide.elements[0]?.text).toBe(plan.slides[index]?.title);
      expect(slide.notes).toBe(`备注 ${index}`);
      const text = slide.elements.map((element) => element.text).join('\n');
      const cells = slide.elements
        .flatMap((element) => element.cells ?? [])
        .map((cell) => cell.text)
        .join('\n');
      for (const bullet of plan.slides[index]!.bullets) {
        const parts = ['table', 'metrics', 'dashboard'].includes(layout)
          ? bullet.split('|').map((cell) => cell.trim())
          : layout === 'swimlane'
            ? bullet.split('\n')
            : [bullet];
        for (const part of parts)
          expect(text.includes(part) || cells.includes(part), `${layout} must keep "${part}"`).toBe(
            true
          );
      }
      // ${layout} exposes a body alias:
      if (!['section', 'table', 'canvas'].includes(layout))
        expect(candidate.allocatedIds[`p${index}:body`]).toBeTruthy();
      const nativeXml = new TextDecoder().decode(next.parts.get(slide.partName));
      expect(nativeXml).toMatch(/<a:solidFill>/);
      expect(nativeXml).toMatch(/<a:rPr[^>]*sz="/);
      const svg = renderSvg(displayList(next.model, slide.slideId, next.parts));
      expect(svg).toMatch(/high-fidelity-vector/);
      expect(svg).toMatch(/<tspan/);
      const palette = themePaletteHex(DECK_THEMES[theme]).map((color) => `#${color.toLowerCase()}`);
      expect(
        palette.some((color) => svg.toLowerCase().includes(color)),
        `${layout} uses theme palette`
      ).toBe(true);
      expect(svg.includes('< & >')).toBe(false); // XML text must be escaped
    });
  }
);

test('overfull layouts retain all items on consecutive slides; invalid themes fail atomically', () => {
  const opened = openDocument(createPresentation('原文'), testHost);
  const continued = applyCommands(
    opened,
    [
      {
        type: 'insertSlide',
        clientRef: 'bad',
        theme: 'business',
        layout: 'steps',
        bullets: ['1', '2', '3', '4', '5']
      }
    ],
    testHost
  );
  expect(continued.model.slides).toHaveLength(2);
  const addedText = continued.model.slides
    .slice(1)
    .map((slide) => slide.elements.map((element) => element.text).join('\n'));
  expect(addedText[0]).toContain('4');
  expect(addedText[0]).toContain('5');
  expect(() =>
    composeDeck({
      title: 'x',
      theme: 'unknown',
      slides: [{ clientRef: 'p', title: 'x' }]
    } as never)
  ).toThrow(/DeckPlan/);
  expect(inspectDocument(opened).slides[0]?.elements[0]?.text).toBe('原文');
  const appended = applyCommands(
    opened,
    composeDeck({
      title: 'x',
      theme: 'report',
      designMode: 'newTheme',
      slides: [
        {
          clientRef: 'p',
          title: '新增',
          layout: 'columns',
          bullets: ['左', '右']
        }
      ]
    }),
    testHost
  );
  expect(appended.model.slides.length).toBe(2);
});

test('uploaded-template composition clones real pages and inherits their text styling', () => {
  const opened = openDocument(createPresentation('模板标题'), testHost);
  const template = opened.model.slides[0]!;
  const title = template.elements.find((element) => element.name === 'Title 1')!;
  const body = template.elements.find((element) => element.name === 'Body 2')!;
  const candidate = applyCommands(
    opened,
    composeDeck(
      {
        title: '严格跟随模板',
        designMode: 'preserveTemplate',
        replaceExisting: true,
        slides: [
          {
            clientRef: 'one',
            templateSlideId: template.slideId,
            titleElementId: title.elementId,
            bodyElementId: body.elementId,
            title: '第一页',
            bullets: ['保留字号', '保留段落']
          },
          {
            clientRef: 'two',
            templateSlideId: template.slideId,
            titleElementId: title.elementId,
            bodyElementId: body.elementId,
            title: '第二页',
            bullets: ['继续沿用同一模板']
          }
        ]
      },
      undefined,
      [template.slideId]
    ),
    testHost
  );
  const next = openDocument(candidate.output, testHost);
  expect(next.model.slides.length).toBe(2);
  for (const [index, slide] of next.model.slides.entries()) {
    const nextTitle = slide.elements.find((element) => element.name === 'Title 1')!;
    const nextBody = slide.elements.find((element) => element.name === 'Body 2')!;
    expect(nextTitle.text).toBe(index ? '第二页' : '第一页');
    expect(nextTitle.fontSize).toBe(title.fontSize); // template title run styling is inherited
    expect(nextBody.fontSize).toBe(body.fontSize); // template body run styling is inherited
    expect([
      nextTitle.xEmu,
      nextTitle.yEmu,
      nextTitle.cxEmu,
      nextTitle.cyEmu,
      nextBody.xEmu,
      nextBody.yEmu,
      nextBody.cxEmu,
      nextBody.cyEmu
    ]).toEqual([
      title.xEmu,
      title.yEmu,
      title.cxEmu,
      title.cyEmu,
      body.xEmu,
      body.yEmu,
      body.cxEmu,
      body.cyEmu
    ]); // template geometry remains exact
  }
  expect(next.parts.has('ppt/slideMasters/slideMaster1.xml')).toBe(true);
  expect(next.parts.has('ppt/slideLayouts/slideLayout1.xml')).toBe(true);
});

test('template aliases follow explicitly selected text objects instead of placeholder-name guesses', () => {
  const opened = openDocument(createPresentation('模板标题'), testHost);
  const source = opened.model.slides[0]!;
  const title = source.elements.find((element) => element.name === 'Title 1')!;
  const body = source.elements.find((element) => element.name === 'Body 2')!;
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'duplicateSlide',
        sourceSlideId: source.slideId,
        titleElementId: body.elementId,
        bodyElementId: title.elementId,
        clientRef: 'mapped'
      },
      {
        type: 'setTextBody',
        elementId: 'mapped:title',
        stylePolicy: 'inheritFirstRun',
        paragraphs: [{ runs: [{ text: '写入指定正文框' }] }]
      },
      {
        type: 'setTextBody',
        elementId: 'mapped:body',
        stylePolicy: 'inheritFirstRun',
        paragraphs: [{ runs: [{ text: '写入指定标题框' }] }]
      }
    ],
    testHost
  );
  const created = candidate.model.slides.find(
    (slide) => slide.slideId === candidate.allocatedIds.mapped
  )!;
  expect(created.elements.find((element) => element.name === 'Body 2')?.text).toBe(
    '写入指定正文框'
  );
  expect(created.elements.find((element) => element.name === 'Title 1')?.text).toBe(
    '写入指定标题框'
  );
});

test('text-only replacement preserves existing template formatting by default', () => {
  const opened = openDocument(createPresentation('模板标题'), testHost);
  const title = opened.model.slides[0]!.elements.find((element) => element.name === 'Title 1')!;
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'setTextBody',
        elementId: title.elementId,
        paragraphs: [{ runs: [{ text: '更新标题' }] }]
      }
    ],
    testHost
  );
  const updated = candidate.model.slides[0]!.elements.find(
    (element) => element.elementId === title.elementId
  )!;
  expect(updated.text).toBe('更新标题');
  expect([
    updated.fontSize,
    updated.textColor,
    updated.bold,
    updated.xEmu,
    updated.yEmu,
    updated.cxEmu,
    updated.cyEmu
  ]).toEqual([
    title.fontSize,
    title.textColor,
    title.bold,
    title.xEmu,
    title.yEmu,
    title.cxEmu,
    title.cyEmu
  ]);
  const explicit = applyCommands(
    opened,
    [
      {
        type: 'setTextBody',
        elementId: title.elementId,
        paragraphs: [{ runs: [{ text: '显式字号', fontSizeHundredths: 1200 }] }]
      }
    ],
    testHost
  );
  expect(
    explicit.model.slides[0]!.elements.find((element) => element.elementId === title.elementId)!
      .fontSize
  ).toBe(16); // 12 pt at 96 dpi.
});

test('template preservation and a new generated theme are mutually explicit', () => {
  const opened = openDocument(createPresentation('模板'), testHost);
  expect(() =>
    composeDeck(
      {
        title: '冲突',
        designMode: 'preserveTemplate',
        theme: 'tech',
        slides: [{ clientRef: 'p', title: '标题', layout: 'hero' }]
      },
      undefined,
      opened.model.slides.map((slide) => slide.slideId)
    )
  ).toThrow(/designMode=newTheme/);
});

test('effects and fonts are theme-driven: cover gradients, theme EA font and semantic re-skin', () => {
  const opened = openDocument(createPresentation('年度战略', 'luxury'), testHost);
  const deck = applyCommands(
    opened,
    composeDeck({
      title: '年度战略',
      theme: 'luxury',
      designMode: 'newTheme',
      slides: [
        {
          clientRef: 'c',
          title: '年度战略',
          layout: 'cover',
          bullets: ['轻奢视觉体系']
        },
        {
          clientRef: 'b',
          title: '要点',
          layout: 'bullets',
          bullets: ['品牌升级', '渠道扩张']
        }
      ]
    }),
    testHost
  );
  const next = openDocument(deck.output, testHost);
  const coverSvg = renderSvg(displayList(next.model, next.model.slides[0]!.slideId, next.parts));
  expect(coverSvg.toLowerCase().includes('lineargradient')).toBe(true); // cover edge renders as a theme gradient
  expect(coverSvg.includes(DECK_THEMES.luxury.fonts.majorEa)).toBe(true); // cover title uses the theme major EA font
  const themed = applyCommands(
    openDocument(deck.output, testHost),
    [{ type: 'applyTheme', theme: 'tech' }],
    testHost
  );
  const techDoc = openDocument(themed.output, testHost);
  const svg = renderSvg(
    displayList(techDoc.model, techDoc.model.slides[1]!.slideId, techDoc.parts)
  );
  expect(svg.includes(`#${DECK_THEMES.tech.accent.toLowerCase()}`)).toBe(true); // re-skin follows the target palette
});

test('composing onto a default deck installs the generated theme before resolving colors', () => {
  const document = openDocument(createPresentation('原始'), testHost);
  const next = applyCommands(
    document,
    composeDeck(
      {
        title: '经营报告',
        designMode: 'newTheme',
        theme: 'business',
        replaceExisting: true,
        slides: [{ title: '经营概览', clientRef: 'one', layout: 'cover', bullets: ['季度目标'] }]
      },
      undefined,
      inspectDocument(document).slides.map((slide) => slide.slideId)
    ),
    testHost
  );
  const reopened = openDocument(next.output, testHost);
  const view = inspectDocument(reopened);
  const svg = renderSvg(displayList(reopened.model, view.slides[0]!.slideId, reopened.parts));
  expect(svg.includes('#' + DECK_THEMES.business.ink.toLowerCase())).toBe(true); // cover uses the requested background palette
});
