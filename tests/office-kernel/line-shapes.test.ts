import { expect, test } from 'vitest';
import { designedPresentation } from './fixtures.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import {
  displayList,
  renderSvg
} from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { testHost } from './host.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';

const shape = (options: {
  id: number;
  name: string;
  preset: string;
  cx: number;
  cy: number;
  dash?: string;
}) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${options.id}" name="${options.name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
  `<p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="${options.cx}" cy="${options.cy}"/></a:xfrm>` +
  `<a:prstGeom prst="${options.preset}"><a:avLst/></a:prstGeom>` +
  `<a:ln w="25400"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>` +
  `${options.dash ? `<a:prstDash val="${options.dash}"/>` : ''}</a:ln>` +
  `</p:spPr>` +
  `<p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>`;

function renderSlide(shapes: string) {
  const opened = openDocument(designedPresentation(), testHost);
  const parts = new Map(opened.parts);
  const encode = (text: string) => new TextEncoder().encode(text);
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  const slide = decode(parts.get('ppt/slides/slide1.xml')!);
  parts.set('ppt/slides/slide1.xml', encode(slide.replace('</p:spTree>', `${shapes}</p:spTree>`)));
  const result = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const list = displayList(result.model, result.model.slides[0]!.slideId, result.parts);
  return { names: list.items.map((item) => item.name), svg: renderSvg(list) };
}

test('a horizontal line keeps its zero height instead of being dropped', () => {
  const { names, svg } = renderSlide(
    shape({ id: 41, name: 'Flat line', preset: 'line', cx: 1828800, cy: 0 })
  );
  expect(names).toContain('Flat line');
  expect(svg.toLowerCase()).toContain('stroke="#ff0000"');
});

test('a zero-height preset that is not a line is still dropped', () => {
  const { names } = renderSlide(
    shape({ id: 42, name: 'Flat rect', preset: 'rect', cx: 1828800, cy: 0 })
  );
  expect(names).not.toContain('Flat rect');
});

test('a dashed line carries its dash pattern into the rendering', () => {
  const { svg } = renderSlide(
    shape({ id: 43, name: 'Dashed line', preset: 'line', cx: 1828800, cy: 914400, dash: 'dash' })
  );
  expect(svg).toContain('stroke-dasharray');
});
