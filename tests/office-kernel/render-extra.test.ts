import { expect, test } from 'vitest';
import { parseEmbeddedFont } from '../../packages/office-kernel/src/render-font.js';
import { renderMetafile } from '../../packages/office-kernel/src/render-metafile.js';
import { designedPresentation } from './fixtures.js';
import { openDocument } from '../../packages/office-kernel/src/document.js';
import { cssFontFamily, displayList, renderSvg } from '../../packages/office-kernel/src/render.js';
import { testHost } from './host.js';
import type { DisplayList } from '../../packages/office-kernel/src/render-tree.js';
import { zipFromParts } from '../../packages/office-kernel/src/zip.js';

test('renders SVG-only Office picture extensions through embedded relationships', () => {
  const opened = openDocument(designedPresentation(), testHost);
  const parts = new Map(opened.parts);
  const encode = (text: string) => new TextEncoder().encode(text);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml'));
  parts.set(
    'ppt/slides/slide1.xml',
    encode(
      slide.replaceAll(
        '<a:blip r:embed="rId2"/>',
        '<a:blip><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="rIdSvg"/></a:ext></a:extLst></a:blip>'
      )
    )
  );
  const relationships = new TextDecoder().decode(parts.get('ppt/slides/_rels/slide1.xml.rels'));
  parts.set(
    'ppt/slides/_rels/slide1.xml.rels',
    encode(
      relationships.replace(
        '</Relationships>',
        '<Relationship Id="rIdSvg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/stars.svg"/></Relationships>'
      )
    )
  );
  parts.set(
    'ppt/slides/media/stars.svg',
    encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="4" fill="gold"/></svg>'
    )
  );
  const result = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const list = displayList(result.model, result.model.slides[0]!.slideId, result.parts);
  expect(list.items.some((item) => item.imageUrl?.startsWith('data:image/svg+xml;base64,'))).toBe(
    true
  );
  expect(renderSvg(list)).toContain('data:image/svg+xml;base64,');
  parts.set(
    'ppt/slides/_rels/slide1.xml.rels',
    encode(
      relationships.replace(
        '</Relationships>',
        '<Relationship Id="rIdSvg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://example.invalid/stars.svg" TargetMode="External"/></Relationships>'
      )
    )
  );
  const external = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  expect(
    displayList(external.model, external.model.slides[0]!.slideId, external.parts).items.some(
      (item) => item.imageUrl?.startsWith('data:image/svg+xml')
    )
  ).toBe(false);
});

test('mixed-script dates flow across font changes without absolute span positions', () => {
  const text = '测试 3 天变为 9/24、9/28、9/29（顺延 1 个工作日）';
  for (const [align, anchor, x] of [
    ['left', 'start', 40],
    ['center', 'middle', 490],
    ['right', 'end', 940]
  ] as const) {
    const list: DisplayList = {
      slideId: 'mixed-script',
      width: 1000,
      height: 500,
      profile: 'high-fidelity-vector',
      coverage: { total: 1, rendered: 1, missing: [] },
      unsupportedVisuals: [],
      items: [
        {
          elementId: 'schedule',
          kind: 'shape',
          name: 'Schedule',
          x: 40,
          y: 40,
          width: 900,
          height: 400,
          body: { anchor: 't', insetL: 0, insetR: 0, insetT: 0, insetB: 0, autofitScale: 1 },
          paragraphs: [
            {
              align,
              level: 0,
              bullet: { kind: 'char', char: '•' },
              runs: [{ text, fontSizePt: 20, latin: 'Arial', ea: '微软雅黑', color: '#123456' }]
            }
          ]
        }
      ]
    };
    const svg = renderSvg(list);
    const lines = [...svg.matchAll(/<text\b([^>]*)>(.*?)<\/text>/gs)];
    expect(lines.length).toBe(1);
    expect(lines[0]![1]).toMatch(new RegExp(`x="${x.toFixed(2)}"`));
    expect(lines[0]![1]).toMatch(new RegExp(`text-anchor="${anchor}"`));
    const spans = [...lines[0]![2]!.matchAll(/<tspan\b([^>]*)>(.*?)<\/tspan>/gs)];
    expect(spans.length > 3).toBe(true); // fixture exercises Latin/CJK font changes and bullet
    expect(spans.map((span) => span[2]).join('')).toBe('• ' + text);
    for (const span of spans) expect(span[1]).not.toMatch(/\b(?:x|dx|textLength)=/); // actual glyph advances must determine adjacent span positions
    expect(svg).toMatch(/PingFang SC/);
    expect(svg).toMatch(/fill="#123456"/);
  }
});

test('single-spaced title stays clear of a subtitle below its text box', () => {
  const title = (text: string) => ({
    align: 'left' as const,
    level: 0,
    runs: [{ text, fontSizePt: 33, bold: true, latin: 'Arial', ea: '微软雅黑' }]
  });
  const list: DisplayList = {
    slideId: 'title-spacing',
    width: 1280,
    height: 720,
    profile: 'high-fidelity-vector',
    coverage: { total: 2, rendered: 2, missing: [] },
    unsupportedVisuals: [],
    items: [
      {
        elementId: 'title',
        kind: 'shape',
        name: 'Title',
        x: 72,
        y: 100,
        width: 682,
        height: 115,
        body: { anchor: 'ctr', insetL: 0, insetR: 0, insetT: 0, insetB: 0, autofitScale: 1 },
        paragraphs: [
          title('Token-level Proximal Policy Optimization'),
          title('for Query Generation')
        ]
      },
      {
        elementId: 'subtitle',
        kind: 'shape',
        name: 'Subtitle',
        x: 75,
        y: 235,
        width: 690,
        height: 34,
        body: { anchor: 'ctr', insetL: 0, insetR: 0, insetT: 0, insetB: 0, autofitScale: 1 },
        paragraphs: [
          {
            align: 'left',
            level: 0,
            runs: [{ text: 'EMNLP 2025 Main', fontSizePt: 15, latin: 'Arial' }]
          }
        ]
      }
    ]
  };
  const svg = renderSvg(list);
  const lines = [...svg.matchAll(/<text\b[^>]*\by="([\d.]+)"[^>]*>(.*?)<\/text>/gs)];
  expect(lines.length).toBe(4); // the first title paragraph wraps into two lines
  const lastTitleBaseline = Number(lines[2]![1]);
  const subtitleBaseline = Number(lines[3]![1]);
  expect(subtitleBaseline - lastTitleBaseline).toBeGreaterThan(20); // title glyphs must clear the subtitle
});

test('CJK body text keeps readable default leading and explicit spacing wins', () => {
  const make = (lineSpacing?: number): DisplayList => ({
    slideId: 'cjk-spacing',
    width: 640,
    height: 360,
    profile: 'high-fidelity-vector',
    coverage: { total: 1, rendered: 1, missing: [] },
    unsupportedVisuals: [],
    items: [
      {
        elementId: 'body',
        kind: 'shape',
        name: 'Body',
        x: 40,
        y: 40,
        width: 500,
        height: 220,
        body: { anchor: 't', insetL: 0, insetR: 0, insetT: 0, insetB: 0, autofitScale: 1 },
        paragraphs: [
          {
            align: 'left',
            level: 0,
            ...(lineSpacing !== undefined ? { lineSpacing } : {}),
            runs: [
              { text: '第一行说明\n第二行说明', fontSizePt: 18, latin: 'Arial', ea: '微软雅黑' }
            ]
          }
        ]
      }
    ]
  });
  const baselineGap = (list: DisplayList) => {
    const lines = [...renderSvg(list).matchAll(/<text\b[^>]*\by="([\d.]+)"[^>]*>/g)];
    expect(lines.length).toBe(2);
    return Number(lines[1]![1]) - Number(lines[0]![1]);
  };
  expect(Math.abs(baselineGap(make()) - 28.79)).toBeLessThan(0.02);
  expect(Math.abs(baselineGap(make(1.5)) - 35.99)).toBeLessThan(0.02);
});

function be16(value: number): number[] {
  return [(value >> 8) & 255, value & 255];
}

function be32(value: number): number[] {
  return [(value >>> 24) & 255, (value >> 16) & 255, (value >> 8) & 255, value & 255];
}

test('embedded TTF cmap/hmtx drives advance width', () => {
  const cmap = Uint8Array.from([
    ...be16(0),
    ...be16(1),
    ...be16(3),
    ...be16(1),
    ...be32(12),
    ...be16(4),
    ...be16(32),
    ...be16(0),
    ...be16(4),
    ...be16(4),
    ...be16(0),
    ...be16(0),
    ...be16(0x20),
    ...be16(0xffff),
    ...be16(0),
    ...be16(0x20),
    ...be16(0xffff),
    ...be16((1 - 0x20) & 0xffff),
    ...be16(0),
    ...be16(0),
    ...be16(0)
  ]);
  const head = new Uint8Array(54);
  new DataView(head.buffer).setUint16(18, 1000, false);
  const hhea = new Uint8Array(36);
  new DataView(hhea.buffer).setUint16(34, 2, false);
  const hmtx = Uint8Array.from([...be16(500), ...be16(0), ...be16(800), ...be16(0)]);
  const tables = [
    { name: 'cmap', bytes: cmap },
    { name: 'head', bytes: head },
    { name: 'hhea', bytes: hhea },
    { name: 'hmtx', bytes: hmtx }
  ];
  let offset = 12 + tables.length * 16;
  const directory = tables.flatMap((table) => {
    const entry = [
      table.name.charCodeAt(0),
      table.name.charCodeAt(1),
      table.name.charCodeAt(2),
      table.name.charCodeAt(3),
      ...be32(0),
      ...be32(offset),
      ...be32(table.bytes.length)
    ];
    offset += table.bytes.length;
    return entry;
  });
  const font = Uint8Array.from([
    0,
    1,
    0,
    0,
    ...be16(tables.length),
    ...be16(0),
    ...be16(0),
    ...be16(0),
    ...directory,
    ...tables.flatMap((table) => [...table.bytes])
  ]);
  const metrics = parseEmbeddedFont(font);
  expect(metrics).toBeTruthy();
  expect(Math.round(metrics!.advance(' ', 10) ?? 0)).toBe(8);
});

test('designed deck chart and smartart stay on the render tree', () => {
  const opened = openDocument(designedPresentation(), testHost);
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  expect(list.items.some((item) => item.chartView?.series[0]?.values.includes(5))).toBe(true);
  expect(list.items.some((item) => item.smartArtView?.nodes.length === 2)).toBe(true);
});

test('Wingdings bullets and East-Asian fonts stay readable', () => {
  const opened = openDocument(designedPresentation(), testHost);
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const body = list.items.find((item) => item.name === 'Body 13');
  expect(body?.paragraphs?.[0]?.bullet?.char).toBe('●');
  expect(body?.paragraphs?.[0]?.runs[0]?.ea).toBe('微软雅黑');
  expect((body?.paragraphs?.[0]?.lineSpacing ?? 0) > 1).toBe(true);
  const svg = renderSvg(list);
  expect(svg).toMatch(/● /);
  expect(svg).not.toMatch(/>q </);
  expect(svg).toMatch(/微软雅黑/);
  expect(svg).toMatch(/PingFang SC/);
  expect(cssFontFamily('Arial', '微软雅黑', '同一')).toBe(
    "'微软雅黑', 'Microsoft YaHei', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', Arial, sans-serif"
  );
});

test('WMF polygon records become SVG', () => {
  const opened = openDocument(designedPresentation(), testHost);
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const wmf = list.items.find((item) => item.name === 'Wmf 10');
  expect(wmf?.vectorSvg?.body ?? '').toMatch(/polygon/);
  expect(renderMetafile(opened.parts.get('ppt/media/mark.wmf')!)?.body.includes('polygon')).toBe(
    true
  );
});
