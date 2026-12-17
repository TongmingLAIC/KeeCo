import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

/** A line shape whose a:ln carries the given attributes and child elements. */
function lineShape(attrs: string, children: string) {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="100" name="连线"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="1828800" cy="0"/></a:xfrm>` +
    `<a:prstGeom prst="line"><a:avLst/></a:prstGeom>` +
    `<a:ln w="38100" ${attrs}><a:solidFill><a:srgbClr val="000000"/></a:solidFill>${children}</a:ln>` +
    `</p:spPr></p:sp>`
  );
}

function render(attrs = '', children = '') {
  const base = openDocument(createPresentation('线'), testHost);
  const parts = new Map(base.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml')!);
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(
      slide.replace('</p:spTree>', lineShape(attrs, children) + '</p:spTree>')
    )
  );
  const opened = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const item = list.items.find((entry) => entry.name === '连线')!;
  return { item, svg: renderSvg(list) };
}

test('a:ln@cap=rnd maps to a round stroke-linecap', () => {
  const { item, svg } = render('cap="rnd"');
  expect(item.line?.cap).toBe('round');
  expect(svg).toContain('stroke-linecap="round"');
});

test('a:ln@cap=sq maps to square', () => {
  const { item, svg } = render('cap="sq"');
  expect(item.line?.cap).toBe('square');
  expect(svg).toContain('stroke-linecap="square"');
});

test('a:round / a:bevel / a:miter children map to stroke-linejoin', () => {
  for (const [child, join] of [
    ['<a:round/>', 'round'],
    ['<a:bevel/>', 'bevel'],
    ['<a:miter/>', 'miter']
  ] as const) {
    const { item, svg } = render('', child);
    expect(item.line?.join, child).toBe(join);
    expect(svg, child).toContain(`stroke-linejoin="${join}"`);
  }
});

test('a line without cap or join emits neither attribute', () => {
  const { item, svg } = render();
  expect(item.line?.cap).toBeUndefined();
  expect(item.line?.join).toBeUndefined();
  expect(svg).not.toContain('stroke-linecap');
  expect(svg).not.toContain('stroke-linejoin');
});
