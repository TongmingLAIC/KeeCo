import { expect, test } from 'vitest';
import { DRAWING_KINDS } from '../../packages/plugins/src/modules/office/kernel/src/drawing-kinds.js';
import {
  displayList,
  renderSvg
} from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { designedPresentation } from './fixtures.js';
import { testHost } from './host.js';

/** Insert one `prstGeom` shape so the renderer has to draw the given preset. */
function shapeOnSlide(preset: string, id: number): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Probe ${preset}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="1828800" cy="1371600"/></a:xfrm>` +
    `<a:prstGeom prst="${preset}"><a:avLst/></a:prstGeom>` +
    `<a:solidFill><a:srgbClr val="4F81BD"/></a:solidFill></p:spPr></p:sp>`
  );
}

function renderedPresets(presets: string[]): string[] {
  const opened = openDocument(designedPresentation(), testHost);
  const parts = new Map(opened.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml'));
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(
      slide.replace(
        '</p:spTree>',
        `${presets.map((preset, index) => shapeOnSlide(preset, 100 + index)).join('')}</p:spTree>`
      )
    )
  );
  const result = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const list = displayList(result.model, result.model.slides[0]!.slideId, result.parts);
  return list.items
    .filter((item) => item.name.startsWith('Probe '))
    .map((item) => item.name.slice('Probe '.length));
}

// `path` and `text` are authored layers, not preset geometry.
const PRESET_KINDS = DRAWING_KINDS.filter((kind) => kind !== 'path' && kind !== 'text');

test('every insertable drawing kind is a real preset the renderer can draw', () => {
  const drawn = new Set(renderedPresets(PRESET_KINDS));
  const missing = PRESET_KINDS.filter((kind) => !drawn.has(kind));
  expect(missing).toEqual([]);
});

test('the insertable set covers the common shape-gallery categories', () => {
  // Regression for the gallery offering 169 shapes while only 8 inserted.
  expect(PRESET_KINDS.length).toBeGreaterThanOrEqual(80);
  for (const kind of [
    'rtTriangle',
    'parallelogram',
    'trapezoid',
    'pentagon',
    'octagon',
    'star5',
    'heart',
    'sun',
    'moon',
    'cloud',
    'plus',
    'leftArrow',
    'upArrow',
    'downArrow',
    'flowChartDecision',
    'flowChartTerminator',
    'wedgeRectCallout',
    'ribbon',
    'line'
  ])
    expect(PRESET_KINDS).toContain(kind);
});

test('a shape inserted with a newly enabled preset reaches the SVG', () => {
  const opened = openDocument(designedPresentation(), testHost);
  const parts = new Map(opened.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml'));
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(
      slide.replace('</p:spTree>', `${shapeOnSlide('star5', 200)}</p:spTree>`)
    )
  );
  const result = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const list = displayList(result.model, result.model.slides[0]!.slideId, result.parts);
  const star = list.items.find((item) => item.name === 'Probe star5');
  expect(star?.shapePath).toMatch(/^M/);
  expect(renderSvg(list)).toContain(`d="${star!.shapePath}"`);
});

test('a line inserted through insertDrawing persists and renders as a stroke', () => {
  const opened = openDocument(createPresentation('直线测试'), testHost);
  const edited = applyCommands(
    opened,
    [
      {
        type: 'insertDrawing',
        slideId: opened.model.slides[0]!.slideId,
        layers: [
          {
            kind: 'line',
            name: '直线',
            x: 30,
            y: 30,
            w: 40,
            h: 30,
            stroke: 'accent1',
            strokeWidth: 1.5
          }
        ]
      }
    ],
    testHost
  );
  const reopened = openDocument(edited.output, testHost);
  const list = displayList(reopened.model, reopened.model.slides[0]!.slideId, reopened.parts);
  const line = list.items.find((item) => item.name === '直线');
  expect(line?.shapePath).toMatch(/^M0,0L\d/);
  expect(line?.fill?.kind).toBe('none');
  // 1.5 pt of stroke converts to 2 px in the display list (EMU_PER_PX).
  expect(line?.line?.width).toBe(2);
  const svg = renderSvg(list);
  expect(svg).toContain(`d="${line!.shapePath}"`);
  expect(svg.toLowerCase()).toContain('stroke=');
});

test('a single-arrow line persists its arrowhead and renders it', () => {
  const opened = openDocument(createPresentation('单箭头直线测试'), testHost);
  const edited = applyCommands(
    opened,
    [
      {
        type: 'insertDrawing',
        slideId: opened.model.slides[0]!.slideId,
        layers: [
          {
            kind: 'line',
            name: '单箭头直线',
            x: 30,
            y: 30,
            w: 40,
            h: 30,
            stroke: 'accent1',
            strokeWidth: 1.5,
            tailEnd: 'triangle'
          }
        ]
      }
    ],
    testHost
  );
  const reopened = openDocument(edited.output, testHost);
  const list = displayList(reopened.model, reopened.model.slides[0]!.slideId, reopened.parts);
  const line = list.items.find((item) => item.name === '单箭头直线');
  expect(line?.shapePath).toMatch(/^M0,0L\d/);
  expect(line?.triangleEnd).toBe(true);
  expect(line?.fill?.kind).toBe('none');
  const svg = renderSvg(list);
  expect(svg).toContain('<marker');
  expect(svg).toContain('marker-end=');
});

test('a double-arrow line persists both arrowheads and renders both markers', () => {
  const opened = openDocument(createPresentation('双箭头直线测试'), testHost);
  const edited = applyCommands(
    opened,
    [
      {
        type: 'insertDrawing',
        slideId: opened.model.slides[0]!.slideId,
        layers: [
          {
            kind: 'line',
            name: '双箭头直线',
            x: 30,
            y: 30,
            w: 40,
            h: 30,
            stroke: 'accent1',
            strokeWidth: 1.5,
            headEnd: 'triangle',
            tailEnd: 'triangle'
          }
        ]
      }
    ],
    testHost
  );
  const reopened = openDocument(edited.output, testHost);
  const list = displayList(reopened.model, reopened.model.slides[0]!.slideId, reopened.parts);
  const line = list.items.find((item) => item.name === '双箭头直线');
  expect(line?.shapePath).toMatch(/^M0,0L\d/);
  expect(line?.triangleStart).toBe(true);
  expect(line?.triangleEnd).toBe(true);
  const svg = renderSvg(list);
  expect(svg).toContain('marker-start=');
  expect(svg).toContain('marker-end=');
});
