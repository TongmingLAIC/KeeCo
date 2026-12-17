import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

/** A line shape whose a:ln carries the given head/tail end elements. */
function line(ends: string) {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="100" name="箭头"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="1828800" cy="0"/></a:xfrm>` +
    `<a:prstGeom prst="line"><a:avLst/></a:prstGeom>` +
    `<a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill>${ends}</a:ln>` +
    `</p:spPr></p:sp>`
  );
}

function render(ends: string) {
  const base = openDocument(createPresentation('箭头'), testHost);
  const parts = new Map(base.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml')!);
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(slide.replace('</p:spTree>', line(ends) + '</p:spTree>'))
  );
  const opened = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const item = list.items.find((entry) => entry.name === '箭头')!;
  return { item, svg: renderSvg(list) };
}

/** The first markerWidth/markerHeight pair in the SVG. */
function markerSize(svg: string) {
  const match = svg.match(/markerWidth="([\d.]+)" markerHeight="([\d.]+)"/);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : undefined;
}

test('a large tail end scales the marker up', () => {
  const { item, svg } = render('<a:tailEnd type="triangle" w="lg" len="lg"/>');
  expect(item.arrowEndSize).toEqual({ width: 6, length: 6 });
  const size = markerSize(svg)!;
  expect(size.width).toBe(6); // markerWidth = length
  expect(size.height).toBe(6); // markerHeight = width
});

test('a small head end scales the start marker down', () => {
  const { item, svg } = render('<a:headEnd type="triangle" w="sm" len="sm"/>');
  expect(item.arrowStartSize).toEqual({ width: 3, length: 3 });
  expect(markerSize(svg)).toEqual({ width: 3, height: 3 });
});

test('a medium tail end matches the default marker box', () => {
  const { svg } = render('<a:tailEnd type="triangle" w="med" len="med"/>');
  expect(markerSize(svg)).toEqual({ width: 4, height: 4 });
});

test('a declared arrow with no size falls back to the default box', () => {
  const { item, svg } = render('<a:tailEnd type="triangle"/>');
  expect(item.arrowEndSize).toBeUndefined();
  expect(markerSize(svg)).toEqual({ width: 4, height: 4 });
});
