import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

/** A one-cell table whose tcPr carries the given vert attribute. */
function deckWithCell(vert: string) {
  const cell =
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>V</a:t></a:r></a:p></a:txBody>` +
    `<a:tcPr ${vert}/></a:tc>`;
  const frame =
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Table 9"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="200"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="100"/></a:tblGrid><a:tr h="200">${cell}</a:tr></a:tbl>` +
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
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  return list.items.find((item) => item.table)!.table!.rows[0]!.cells[0]!;
}

test('reads tcPr@vert onto the cell so vertical text is known', () => {
  expect(cellOf(deckWithCell('vert="vert"')).vert).toBe('vert');
  expect(cellOf(deckWithCell('vert="vert270"')).vert).toBe('vert270');
});

test('leaves vert undefined for a horizontal cell', () => {
  expect(cellOf(deckWithCell('')).vert).toBeUndefined();
  // A horz value is not vertical and must not be recorded.
  expect(cellOf(deckWithCell('vert="horz"')).vert).toBeUndefined();
});

test('renders a vertical cell text inside a rotate(90) group', () => {
  const opened = deckWithCell('vert="vert"');
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  expect(renderSvg(list)).toContain('rotate(90)');
});

test('a horizontal cell text is not rotated', () => {
  const opened = deckWithCell('');
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  expect(renderSvg(list)).not.toContain('rotate(90)');
});
