/** Real kernel/PPTX rendering only. No model calls, model substitutes or shared data. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { presentationTools, type SlideSpec } from './office-instruments.js';

const {
  applyCommands,
  composeDeck,
  createPresentation,
  openDocument,
  displayList,
  renderSvg,
  createNodeHost
} = await presentationTools();

const output = resolve(process.argv[2] ?? '.local/office-layout-geometry');
await mkdir(output, { recursive: true });
const specs: SlideSpec[] = [
  ...(['matrix', 'steps', 'timeline', 'metrics', 'dashboard'] as const).map((layout) => ({
    clientRef: `adaptive-${layout}`,
    layout,
    title: '完整内容按实际容量排版',
    bullets: Array.from({ length: 8 }, (_, i) => `项目 ${i + 1}：完整保留`)
  })),
  {
    clientRef: 'adaptive-table',
    layout: 'table',
    title: '六行五列表格',
    bullets: Array.from({ length: 6 }, (_, i) => `行${i + 1} | 甲 | 乙 | 丙 | 丁`)
  },
  {
    clientRef: 'agenda',
    layout: 'agenda',
    title: 'AgentOS 概念与技术全景',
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
  {
    clientRef: 'section',
    layout: 'section',
    title: '系统架构',
    bullets: ['智能体运行环境与资源治理']
  },
  {
    clientRef: 'metrics',
    layout: 'metrics',
    title: '预算',
    bullets: ['预算 | 120 | 万元', '成本']
  },
  {
    clientRef: 'long-title',
    layout: 'cover',
    title:
      'Resource-aware presentation generation preserves complete titles beyond sixty-four characters',
    bullets: ['完整标题按文本框排版']
  },
  { clientRef: 'end', layout: 'end', title: '交流与讨论', bullets: ['谢谢观看', '欢迎讨论'] }
];
const host = createNodeHost();
let presentation = openDocument(createPresentation('验收'), host);
for (const [index, spec] of specs.entries()) {
  const commands = composeDeck(
    {
      title: spec.title,
      designMode: 'newTheme',
      theme: 'tech',
      replaceExisting: index === 0,
      slides: [spec]
    },
    presentation.model.slides.at(-1)?.slideId,
    presentation.model.slides.map((slide) => slide.slideId)
  );
  const result = applyCommands(presentation, commands, host, { singleSlide: true });
  presentation = openDocument(result.output, host);
  await writeFile(join(output, 'layouts.pptx'), result.output);
}
assert.equal(presentation.model.slides.length, specs.length);
const browser = await chromium.launch({ headless: true });
const checks: Record<string, unknown>[] = [];
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  for (const [index, slide] of presentation.model.slides.entries()) {
    const spec = specs[index]!;
    const list = displayList(presentation.model, slide.slideId, presentation.parts);
    assert.equal(list.items.filter((item) => item.overflow).length, 0);
    const text = slide.elements.map((element) => element.text).join('\n');
    assert(text.includes(spec.title), 'Full title is retained');
    const svg = renderSvg(list);
    await writeFile(join(output, `${spec.clientRef}.svg`), svg);
    await page.setContent(`<style>body{margin:0}svg{width:960px;height:540px}</style>${svg}`);
    const renderedText = await page.locator('svg').textContent();
    for (const bullet of spec.bullets ?? [])
      for (const part of bullet.split('|').map((value) => value.trim()))
        assert(renderedText?.includes(part), `${spec.layout}: missing ${part}`);
    const textBounds = await page.evaluate(() =>
      [...document.querySelectorAll<SVGGElement>('g[data-element]')].flatMap((group) =>
        [...group.querySelectorAll<SVGTextElement>('text')]
          .filter((text) => text.textContent?.trim())
          .map((text) => {
            const box = text.getBBox();
            return { id: group.dataset.element, left: box.x, right: box.x + box.width };
          })
      )
    );
    for (const bound of textBounds) {
      const item = list.items.find((entry) => entry.elementId === bound.id);
      if (item)
        assert(
          bound.left >= item.x - 2 && bound.right <= item.x + item.width + 2,
          `${spec.layout}: text crosses its box ${bound.id}`
        );
    }
    await page.screenshot({ path: join(output, `${spec.clientRef}.png`) });
    checks.push({ layout: spec.layout, allContentPresent: true, overflow: false });
  }
  const chartSource = openDocument(createPresentation('图表容量'), host);
  const chartTitle = '完整图表标题'.repeat(25);
  const chartResult = openDocument(
    applyCommands(
      chartSource,
      [
        {
          type: 'insertChart',
          slideId: chartSource.model.slides[0]!.slideId,
          clientRef: 'chart',
          chartType: 'column',
          title: chartTitle,
          categories: Array.from({ length: 13 }, (_, i) => `类别${i}`),
          series: Array.from({ length: 7 }, (_, i) => ({
            name: `系列${i}`,
            values: Array(13).fill(i + 1)
          })),
          xEmu: 900000,
          yEmu: 1500000,
          cxEmu: 6400000,
          cyEmu: 3000000
        }
      ],
      host
    ).output,
    host
  );
  const chartList = displayList(
    chartResult.model,
    chartResult.model.slides[0]!.slideId,
    chartResult.parts
  );
  const chartSvg = renderSvg(chartList);
  await page.setContent(`<style>body{margin:0}svg{width:960px;height:540px}</style>${chartSvg}`);
  const chartText = await page.locator('svg').textContent();
  assert(chartText?.includes(chartTitle));
  for (let i = 0; i < 13; i++) assert(chartText?.includes(`类别${i}`));
  for (let i = 0; i < 7; i++) assert(chartText?.includes(`系列${i}`));
  const chartItem = chartList.items.find((item) => item.chart)!;
  const chartBounds = await page
    .locator(`g[data-element="${chartItem.elementId}"] text`)
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const bounds = (node as SVGTextElement).getBBox();
        return {
          x: bounds.x,
          y: bounds.y,
          right: bounds.x + bounds.width,
          bottom: bounds.y + bounds.height
        };
      })
    );
  for (const bounds of chartBounds)
    assert(
      bounds.x >= chartItem.x - 2 &&
        bounds.right <= chartItem.x + chartItem.width + 2 &&
        bounds.y >= chartItem.y - 2 &&
        bounds.bottom <= chartItem.y + chartItem.height + 2,
      'Chart labels cross the chart bounds'
    );
  await page.screenshot({ path: join(output, 'adaptive-chart.png') });
  checks.push({
    layout: 'chart',
    categories: 13,
    series: 7,
    fullTitle: true,
    allContentPresent: true,
    overflow: false
  });
} finally {
  await browser.close();
}
await writeFile(
  join(output, 'report.json'),
  JSON.stringify(
    { passed: true, realModel: false, scope: 'native PPTX and SVG rendering', checks },
    null,
    2
  ) + '\n'
);
