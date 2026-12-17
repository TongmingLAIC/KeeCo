import { expect, test } from 'vitest';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { designedPresentation } from './fixtures.js';
import { testHost } from './host.js';

/** A line shape whose a:ln carries the given head/tail end elements. */
function lineWithEnds(ends: string, id = 100): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="箭头直线"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="1828800" cy="1371600"/></a:xfrm>` +
    `<a:prstGeom prst="line"><a:avLst/></a:prstGeom>` +
    `<a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill>${ends}</a:ln>` +
    `</p:spPr></p:sp>`
  );
}

function rendered(ends: string) {
  const opened = openDocument(designedPresentation(), testHost);
  const parts = new Map(opened.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml'));
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(slide.replace('</p:spTree>', `${lineWithEnds(ends)}</p:spTree>`))
  );
  const result = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const list = displayList(result.model, result.model.slides[0]!.slideId, result.parts);
  const item = list.items.find((entry) => entry.name === '箭头直线');
  return { item, svg: renderSvg(list) };
}

test('every DrawingML arrow end type draws an arrowhead', () => {
  for (const type of ['triangle', 'arrow', 'stealth', 'diamond', 'oval']) {
    const { item, svg } = rendered(`<a:tailEnd type="${type}"/>`);
    expect(item?.triangleEnd, type).toBe(true);
    expect(svg, type).toContain('marker-end=');
  }
});

test('a head end draws a start arrowhead for any arrow type', () => {
  const { item, svg } = rendered('<a:headEnd type="stealth"/>');
  expect(item?.triangleStart).toBe(true);
  expect(svg).toContain('marker-start=');
});

test('type="none" draws no arrowhead', () => {
  const { item, svg } = rendered('<a:tailEnd type="none"/>');
  expect(item?.triangleEnd).toBeUndefined();
  expect(svg).not.toContain('marker-end=');
});
