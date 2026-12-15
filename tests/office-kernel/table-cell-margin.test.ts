import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

/** A one-row, one-cell table whose tcPr carries the given margin attributes. */
function deckWithCell(margins: string) {
  const cell =
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>X</a:t></a:r></a:p></a:txBody>` +
    `<a:tcPr ${margins}/></a:tc>`;
  const frame =
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Table 9"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="0" y="0"/><a:ext cx="200" cy="100"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="200"/></a:tblGrid><a:tr h="100">${cell}</a:tr></a:tbl>` +
    `</a:graphicData></a:graphic></p:graphicFrame>`;
  const base = openDocument(createPresentation('表'), testHost);
  const parts = new Map(base.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml')!);
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(slide.replace('</p:spTree>', frame + '</p:spTree>'))
  );
  return openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
}

function cellOf(opened: ReturnType<typeof openDocument>) {
  const slideId = opened.model.slides[0]!.slideId;
  const list = displayList(opened.model, slideId, opened.parts);
  return list.items.find((item) => item.table)!.table!.rows[0]!.cells[0]!;
}

test('reads a cell tcPr margins as px insets', () => {
  // 177800 EMU = 18.667px left; 63500 = 6.667px top.
  const cell = cellOf(deckWithCell('marL="177800" marT="63500" marR="127000" marB="63500"'));
  expect(cell.insetL).toBeCloseTo(177800 / 9525, 3);
  expect(cell.insetT).toBeCloseTo(63500 / 9525, 3);
  expect(cell.insetR).toBeCloseTo(127000 / 9525, 3);
  expect(cell.insetB).toBeCloseTo(63500 / 9525, 3);
});

test('leaves the insets undefined when the cell sets no margins', () => {
  const cell = cellOf(deckWithCell(''));
  expect(cell.insetL).toBeUndefined();
  expect(cell.insetT).toBeUndefined();
});

test('insets the cell text by its own margins instead of the fixed 4/2 padding', () => {
  const opened = deckWithCell('marL="190500" marT="95250"');
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const svg = renderSvg(list);
  // 190500 EMU = 20px left; 95250 EMU = 10px top. The table starts at x=0,y=0.
  expect(svg).toContain('<text x="20.00"');
  expect(svg).toContain('&quot;y&quot;:10');
});
