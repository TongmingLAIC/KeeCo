import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

/** A one-column table whose first cell spans `rowSpan` rows, each `rowH` EMU tall. */
function deckWithVerticalMerge(rowSpan: number, rowH: number) {
  const cell = (attrs: string, text: string) =>
    `<a:tc ${attrs}><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`;
  const bodyRows = Array.from(
    { length: rowSpan - 1 },
    () => `<a:tr h="${rowH}">${cell('vMerge="1"', '')}</a:tr>`
  ).join('');
  const frame =
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Table 9"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="0" y="0"/><a:ext cx="200" cy="400"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="200"/></a:tblGrid>` +
    `<a:tr h="${rowH}">${cell(`rowSpan="${rowSpan}"`, 'A')}</a:tr>` +
    bodyRows +
    `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const base = openDocument(createPresentation('表'), testHost);
  const parts = new Map(base.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml')!);
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(slide.replace('</p:spTree>', frame + '</p:spTree>'))
  );
  return openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
}

function topCell(opened: ReturnType<typeof openDocument>) {
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  return list.items.find((item) => item.table)!.table!.rows[0]!.cells[0]!;
}

test('a vertically merged cell spans the height of every row it covers', () => {
  // 285750 EMU per row = 30px; two rows → the merged cell is 60px tall.
  const cell = topCell(deckWithVerticalMerge(2, 285750));
  expect(cell.height).toBeCloseTo((285750 / 9525) * 2, 3);
});

test('a single-row cell keeps one row of height', () => {
  const cell = topCell(deckWithVerticalMerge(1, 285750));
  expect(cell.height).toBeCloseTo(285750 / 9525, 3);
});

test('the rendered merge rectangle is as tall as the rows it spans', () => {
  const opened = deckWithVerticalMerge(3, 285750);
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const svg = renderSvg(list);
  // 285750 EMU = 30px per row; three rows → a 90px-tall cell rectangle.
  expect(svg).toContain('height="90.00"');
});
