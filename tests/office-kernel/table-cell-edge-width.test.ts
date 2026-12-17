import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

/** A one-cell table whose tcPr carries the given border children. */
function deckWithCell(borders: string) {
  const cell =
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>X</a:t></a:r></a:p></a:txBody>` +
    `<a:tcPr>${borders}</a:tcPr></a:tc>`;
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

function svgOf(opened: ReturnType<typeof openDocument>) {
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  return renderSvg(list);
}

const redLine = (extra = '') => `<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>${extra}`;

test('a thick edge carries its width onto the line', () => {
  // w=38100 EMU = 4px.
  const svg = svgOf(deckWithCell(`<a:lnB w="38100">${redLine()}</a:lnB>`));
  const line = svg.match(/<line[^>]*stroke="#ff0000"[^>]*\/>/)?.[0] ?? '';
  expect(line).toContain('stroke-width="4"');
});

test('a dashed edge carries its dash pattern onto the line', () => {
  const svg = svgOf(
    deckWithCell(`<a:lnB w="12700">${redLine('<a:prstDash val="dash"/>')}</a:lnB>`)
  );
  const line = svg.match(/<line[^>]*stroke="#ff0000"[^>]*\/>/)?.[0] ?? '';
  expect(line).toContain('stroke-dasharray');
});

test('an edge with no width defaults to 1px and no dash', () => {
  const svg = svgOf(deckWithCell(`<a:lnB>${redLine()}</a:lnB>`));
  const line = svg.match(/<line[^>]*stroke="#ff0000"[^>]*\/>/)?.[0] ?? '';
  expect(line).toContain('stroke-width="1"');
  expect(line).not.toContain('stroke-dasharray');
});
