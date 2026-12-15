import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

const tableStyle = (flags: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{A7C3E1B2-4D55-4F10-9B6E-0C8F2A91D4E7}">
<a:tblStyle styleId="{A7C3E1B2-4D55-4F10-9B6E-0C8F2A91D4E7}" styleName="ThemeTable">
<a:wholeTbl><a:tcStyle><a:fill><a:solidFill><a:schemeClr val="lt1"/></a:solidFill></a:fill></a:tcStyle></a:wholeTbl>
<a:band1V><a:tcStyle><a:fill><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:fill></a:tcStyle></a:band1V>
<a:band2V><a:tcStyle><a:fill><a:solidFill><a:srgbClr val="445566"/></a:solidFill></a:fill></a:tcStyle></a:band2V>
<a:firstCol><a:tcStyle><a:fill><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:fill></a:tcStyle></a:firstCol>
<a:lastCol><a:tcStyle><a:fill><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:fill></a:tcStyle></a:lastCol>
</a:tblStyle></a:tblStyleLst>`;

function tableFrame(flags: string): string {
  const cell = (text: string) =>
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`;
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Table 9"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="0" y="0"/><a:ext cx="300" cy="200"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr ${flags}><a:tableStyleId>{A7C3E1B2-4D55-4F10-9B6E-0C8F2A91D4E7}</a:tableStyleId></a:tblPr>` +
    `<a:tblGrid><a:gridCol w="100"/><a:gridCol w="100"/><a:gridCol w="100"/></a:tblGrid>` +
    `<a:tr h="100">${cell('A')}${cell('B')}${cell('C')}</a:tr>` +
    `<a:tr h="100">${cell('D')}${cell('E')}${cell('F')}</a:tr>` +
    `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  );
}

function deckWithTable(flags: string) {
  const base = openDocument(createPresentation('表'), testHost);
  const parts = new Map(base.parts);
  const slide = new TextDecoder().decode(parts.get('ppt/slides/slide1.xml')!);
  parts.set(
    'ppt/slides/slide1.xml',
    new TextEncoder().encode(slide.replace('</p:spTree>', tableFrame(flags) + '</p:spTree>'))
  );
  parts.set('ppt/tableStyles.xml', new TextEncoder().encode(tableStyle(flags)));
  const types = new TextDecoder().decode(parts.get('[Content_Types].xml')!);
  parts.set(
    '[Content_Types].xml',
    new TextEncoder().encode(
      types.replace(
        '</Types>',
        '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-presentationml.tableStyles+xml"/></Types>'
      )
    )
  );
  const rels = new TextDecoder().decode(parts.get('ppt/_rels/presentation.xml.rels')!);
  parts.set(
    'ppt/_rels/presentation.xml.rels',
    new TextEncoder().encode(
      rels.replace(
        '</Relationships>',
        '<Relationship Id="rIdTables" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/></Relationships>'
      )
    )
  );
  return openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
}

/** The first-row fills, in column order, of the deck's single table. */
function firstRowFills(opened: ReturnType<typeof openDocument>): Array<string | undefined> {
  const slideId = opened.model.slides[0]!.slideId;
  const list = displayList(opened.model, slideId, opened.parts);
  const table = list.items.find((item) => item.table)!.table!;
  return table.rows[0]!.cells.map((cell) => cell.fill);
}

test('paints column bands when bandCol is on without first/last column emphasis', () => {
  // No firstRow, so the header band does not touch row 0; columns alternate
  // band1V/band2V across the three grid columns.
  const fills = firstRowFills(deckWithTable('bandCol="1"'));
  expect(fills).toEqual(['#112233', '#445566', '#112233']);
});

test('first and last column emphasis overrides the column bands', () => {
  // firstCol and lastCol paint the outer columns over whatever band sits
  // beneath them; the middle column keeps its band.
  const fills = firstRowFills(deckWithTable('bandCol="1" firstCol="1" lastCol="1"'));
  expect(fills).toEqual(['#ff0000', '#112233', '#00ff00']);
});

test('a cell without any matching style region keeps the whole-table fill', () => {
  // With every emphasis and band off, every cell falls back to wholeTbl (lt1).
  const fills = firstRowFills(deckWithTable(''));
  expect(fills).toEqual(['#ffffff', '#ffffff', '#ffffff']);
});
