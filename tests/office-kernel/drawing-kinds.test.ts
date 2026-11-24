import { expect, test } from 'vitest';
import { DRAWING_KINDS } from '../../packages/plugins/src/modules/office/kernel/src/drawing-kinds.js';
import {
  displayList,
  renderSvg
} from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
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
    'ribbon'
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
