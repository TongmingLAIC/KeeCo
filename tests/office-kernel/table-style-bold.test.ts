import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

/** A one-cell table whose firstRow style region carries the given tcTxStyle. */
function deckWithHeaderStyle(textStyle: string) {
  const styleXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:tblStyle styleId="{X}"><a:wholeTbl><a:tcTxStyle><a:schemeClr val="dk1"/></a:tcTxStyle></a:wholeTbl>` +
    `<a:firstRow>${textStyle}</a:firstRow></a:tblStyle></a:tblStyleLst>`;
  const frame =
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Table 9"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="0" y="0"/><a:ext cx="200" cy="100"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr firstRow="1"><a:tableStyleId>{X}</a:tableStyleId></a:tblPr>` +
    `<a:tblGrid><a:gridCol w="200"/></a:tblGrid>` +
    `<a:tr h="100"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>H</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>` +
    `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const base = openDocument(createPresentation('T'), testHost);
  const parts = new Map(base.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml')!);
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(slide.replace('</p:spTree>', frame + '</p:spTree>'))
  );
  parts.set('ppt/tableStyles.xml', new TextEncoder().encode(styleXml));
  const rels = new TextDecoder().decode(parts.get('ppt/_rels/presentation.xml.rels')!);
  parts.set(
    'ppt/_rels/presentation.xml.rels',
    new TextEncoder().encode(
      rels.replace(
        '</Relationships>',
        '<Relationship Id="rIdT" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/></Relationships>'
      )
    )
  );
  return openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
}

function firstRun(opened: ReturnType<typeof openDocument>) {
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const table = list.items.find((item) => item.table)!.table!;
  return table.rows[0]!.cells[0]!.paragraphs[0]!.runs[0]!;
}

test('a table style header spelled b="on" renders bold', () => {
  const run = firstRun(
    deckWithHeaderStyle('<a:tcTxStyle b="on"><a:schemeClr val="lt1"/></a:tcTxStyle>')
  );
  expect(run.bold).toBe(true);
});

test('a table style header spelled b="0" stays unbold', () => {
  const run = firstRun(
    deckWithHeaderStyle('<a:tcTxStyle b="0"><a:schemeClr val="lt1"/></a:tcTxStyle>')
  );
  expect(run.bold).toBe(false);
});

test('a table style header spelled i="true" renders italic', () => {
  const run = firstRun(
    deckWithHeaderStyle('<a:tcTxStyle i="true"><a:schemeClr val="lt1"/></a:tcTxStyle>')
  );
  expect(run.italic).toBe(true);
});
