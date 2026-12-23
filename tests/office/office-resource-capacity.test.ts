import { expect, test } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { randomBytes } from 'node:crypto';
import { documentByteBudget, assertDocumentResources } from '@keeco/document';
import {
  createPresentation,
  openDocument,
  applyCommands,
  composeDeck,
  displayList
} from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { XlsxFormatEngine } from '../../packages/office/src/xlsx-format.js';
import { PdfFormatEngine } from '../../packages/office/src/pdf-format.js';
import { TextFormatEngine } from '../../packages/office/src/text-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';
import { parseInvocation } from '../../packages/office/src/arguments.js';
const host = createNodeHost();

test('native PPT table capacity uses cell geometry and XML work instead of row and column counts', () => {
  const source = openDocument(createPresentation('表格'), host);
  const command = {
    type: 'insertTable' as const,
    slideId: source.model.slides[0]!.slideId,
    clientRef: 'table',
    rows: 21,
    columns: 11,
    xEmu: 0,
    yEmu: 0,
    cxEmu: 7000000,
    cyEmu: 4000000
  };
  const result = openDocument(applyCommands(source, [command], host).output, host);
  const xml = Buffer.from(result.parts.get(result.model.slides[0]!.partName)!).toString();
  expect(xml.match(/<a:tc>/g)).toHaveLength(231);
  expect(() => applyCommands(source, [{ ...command, cxEmu: 10 }], host)).toThrow(
    /单元格不足 1 像素/
  );
  expect(() =>
    applyCommands(source, [{ ...command, rows: 100000, columns: 100000 }], host)
  ).toThrow(/XML.*资源预算/);
  expect(Buffer.from(source.parts.get(source.model.slides[0]!.partName)!).toString()).not.toContain(
    '<a:tbl>'
  );
});

test('Word and Excel preserve semantic titles beyond 120 characters', () => {
  const title = '完整标题'.repeat(40);
  const word = new DocxFormatEngine().create(title, '');
  const excel = new XlsxFormatEngine().create(title);
  for (const [file, part] of [
    [word.document, 'word/document.xml'],
    [excel.document, 'docProps/core.xml']
  ] as const)
    expect(Buffer.from(new OoxmlPackage(file).part(part)).toString()).toContain(title);
});

test('Word composes 501 blocks and 101 rows; column capacity depends on page geometry', () => {
  const engine = new DocxFormatEngine();
  const source = engine.create('完整内容', '').document;
  const result = engine.compose(source, {
    kind: 'docx',
    title: '完整内容',
    replaceExisting: true,
    blocks: [
      ...Array.from({ length: 501 }, (_, i) => ({ type: 'paragraph', text: `段落${i}` })),
      { type: 'table', rows: Array.from({ length: 101 }, (_, i) => [`行${i}`]) }
    ]
  });
  const xml = Buffer.from(new OoxmlPackage(result.document).part('word/document.xml')).toString();
  expect(xml).toContain('段落500');
  expect(xml).toContain('行100');
  const plan = {
    kind: 'docx',
    title: '宽表',
    blocks: [{ type: 'table', rows: [Array(30).fill('字')] }]
  };
  const before = Buffer.from(source);
  expect(() => engine.compose(source, plan)).toThrow(/每列.*11pt/);
  expect(Buffer.from(source)).toEqual(before);
  expect(() =>
    engine.compose(source, {
      ...plan,
      pageLayout: { orientation: 'landscape', marginLeftPt: 36, marginRightPt: 36 }
    })
  ).not.toThrow();
});

test('Word table inspection retains more than 5000 rows', () => {
  const engine = new DocxFormatEngine();
  const source = engine.create('跨页长表', '').document;
  const result = engine.apply(source, [{ type: 'insertTable', rows: 5001, columns: 1 }]);
  const blocks = result.metadata.blocks as Array<Record<string, unknown>>;
  expect(blocks.find((block) => block.type === 'table')).toMatchObject({ rows: 5001, columns: 1 });
  expect(blocks.filter((block) => block.table === 't1')).toHaveLength(5001);
});

test('PPT retains 13 chart categories, 7 series and 101 edits through public invocation', () => {
  const source = openDocument(createPresentation('图表'), host);
  const slideId = source.model.slides[0]!.slideId;
  const categories = Array.from({ length: 13 }, (_, i) => `类别${i}`);
  const series = Array.from({ length: 7 }, (_, i) => ({
    name: `系列${i}`,
    values: Array(13).fill(i + 1)
  }));
  const result = applyCommands(
    source,
    [
      {
        type: 'insertChart',
        slideId,
        clientRef: 'chart',
        chartType: 'column',
        title: '完整图表标题'.repeat(25),
        categories,
        series,
        xEmu: 900000,
        yEmu: 1500000,
        cxEmu: 6400000,
        cyEmu: 3000000
      }
    ],
    host
  );
  const chartXml = new OoxmlPackage(result.output)
    .names()
    .filter((x) => /^ppt\/charts\/chart\d+\.xml$/.test(x))
    .map((x) => Buffer.from(new OoxmlPackage(result.output).part(x)).toString())
    .join('');
  expect(chartXml).toContain('类别12');
  expect(chartXml).toContain('系列6');
  const commands = Array.from({ length: 101 }, (_, i) => ({
    type: 'setNotes' as const,
    slideId,
    text: `备注${i}`
  }));
  expect(() =>
    parseInvocation('transact', JSON.stringify({ documentId: 'document', commands }))
  ).not.toThrow();
  const notes = applyCommands(source, commands, host);
  expect(
    Buffer.from(new OoxmlPackage(notes.output).part('ppt/notesSlides/notesSlide1.xml')).toString()
  ).toContain('备注100');
});

test('card and table layouts use measured geometry beyond their former slot counts', () => {
  for (const layout of ['matrix', 'steps', 'timeline', 'metrics', 'dashboard', 'table'] as const) {
    const source = openDocument(createPresentation('排版'), host);
    const bullets = Array.from({ length: layout === 'table' ? 6 : 8 }, (_, i) =>
      layout === 'table' ? `行${i} | 值 | 值 | 值 | 值` : `完整项目${i}`
    );
    const plan = {
      title: '排版',
      designMode: 'newTheme' as const,
      theme: 'tech' as const,
      replaceExisting: true,
      slides: [{ clientRef: 'page', title: '完整内容', layout, bullets }]
    };
    const commands = composeDeck(
      plan,
      undefined,
      source.model.slides.map((s) => s.slideId)
    );
    const result = openDocument(applyCommands(source, commands, host).output, host);
    expect(result.model.slides).toHaveLength(1);
    expect(Buffer.from(result.parts.get(result.model.slides[0]!.partName)!).toString()).toContain(
      layout === 'table' ? '行5' : '完整项目7'
    );
    expect(
      displayList(result.model, result.model.slides[0]!.slideId, result.parts).items.filter(
        (x) => x.overflow
      )
    ).toEqual([]);
  }
});

test('a sparse cell at the format row boundary remains readable and editable', () => {
  const engine = new XlsxFormatEngine();
  const book = engine.create('稀疏');
  const sheetId = (engine.inspect(book.document).metadata.sheets as Array<{ sheetId: string }>)[0]!
    .sheetId;
  const xml =
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1048576"><c r="A1048576" t="inlineStr"><is><t>末行</t></is></c></row></sheetData></worksheet>';
  const sparse = new OoxmlPackage(book.document).replace(
    'xl/worksheets/sheet1.xml',
    Buffer.from(xml)
  );
  expect(JSON.stringify(engine.inspect(sparse, { sheetId, cell: 'A1048576' }).metadata)).toContain(
    '末行'
  );
  const changed = engine.apply(sparse, [
    { type: 'setTableCell', sheetId, cell: 'A1048576', value: '修改后' }
  ]);
  expect(
    JSON.stringify(engine.inspect(changed.document, { sheetId, cell: 'A1048576' }).metadata)
  ).toContain('修改后');
});

test('long simple formulas and ranges beyond 5000 calculate; unsupported formulas explain deferral', () => {
  const engine = new XlsxFormatEngine();
  const book = engine.create('计算');
  const sheetId = (engine.inspect(book.document).metadata.sheets as Array<{ sheetId: string }>)[0]!
    .sheetId;
  const saved = engine.apply(book.document, [
    { type: 'setCellFormula', sheetId, cell: 'A1', formula: Array(129).fill('1').join('+') },
    { type: 'setCellFormula', sheetId, cell: 'A2', formula: 'SUM(B1:B6000)' },
    { type: 'setCellFormula', sheetId, cell: 'A3', formula: 'UNSUPPORTED(1)' }
  ]);
  const cells = (
    engine.inspect(saved.document, { sheetId, rowCount: 3, columnCount: 1 }).metadata
      .sheets as Array<{
      cells: Array<{ value: string; calculation: string; calculationReason?: string }>;
    }>
  )[0]!.cells;
  expect(cells[0]).toMatchObject({ value: '129', calculation: 'calculated' });
  expect(cells[1]).toMatchObject({ value: '0', calculation: 'calculated' });
  expect(cells[2]).toMatchObject({
    calculation: 'deferred',
    calculationReason: expect.stringMatching(/不支持/)
  });
});

test('all 1001 text matches are replaced with Unicode and stale input protection', () => {
  const engine = new TextFormatEngine('text');
  const source = Buffer.from('甲🙂\r\n'.repeat(1001));
  const commands = [
    { type: 'replaceSourceText', find: '甲', replacement: '乙', expectedMatches: 1001 }
  ];
  expect(Buffer.from(engine.apply(source, commands).document).toString()).toBe(
    '乙🙂\r\n'.repeat(1001)
  );
  expect(() => engine.apply(source, [{ ...commands[0], expectedMatches: 1000 }])).toThrow();
  expect(source.toString()).toBe('甲🙂\r\n'.repeat(1001));
});

test('PDF with 1001 pages permits targeted inspection and edits', async () => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 1001; i++) pdf.addPage([100, 100]);
  const content = await pdf.save();
  const engine = new PdfFormatEngine();
  const view = await engine.inspect(content, { page: 1001 });
  expect(view.metadata.statistics).toMatchObject({ pages: 1001 });
  expect(view.metadata.pages).toHaveLength(1);
  const edited = await engine.apply(content, [{ type: 'rotatePdfPage', page: 1001, degrees: 90 }]);
  expect((await PDFDocument.load(edited.document)).getPage(1000).getRotation().angle).toBe(90);
}, 60000);

test('files beyond 20 MiB survive actual Office import and export without byte loss', () => {
  const engine = new XlsxFormatEngine();
  const book = engine.create('大文件');
  const payload = randomBytes(21 * 1024 * 1024);
  const content = new OoxmlPackage(book.document).replaceParts({
    'xl/media/preserved.bin': payload
  });
  expect(content.length).toBeGreaterThan(20 * 1024 * 1024);
  const output = engine.export(content).document;
  expect(Buffer.from(new OoxmlPackage(output).part('xl/media/preserved.bin')).equals(payload)).toBe(
    true
  );
  expect(documentByteBudget()).toBeGreaterThan(0);
  expect(() => assertDocumentResources(Number.MAX_SAFE_INTEGER, '大文件验收')).toThrow(
    /当前可用内存/
  );
}, 60000);
