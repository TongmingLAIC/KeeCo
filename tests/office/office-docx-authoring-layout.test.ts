import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DocxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/docx-format.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const source = () =>
  readFileSync(
    new URL(
      '../../packages/plugins/src/modules/office/kernel/templates/article.docx',
      import.meta.url
    )
  );
const xml = (bytes: Uint8Array, name: string) =>
  new TextDecoder().decode(new OoxmlPackage(bytes).part(name));
type Block = {
  blockId: string;
  type: string;
  text?: string;
  style?: string;
  format: Record<string, unknown>;
  gridWidthsPt?: number[];
  cells?: Array<{ background?: string; cellMarginPt?: number }>;
};

it('resolves Word heading spellings to existing styles without inventing template styles', () => {
  const original = source();
  const composed = engine.compose(original, {
    kind: 'docx',
    title: '行业报告',
    replaceExisting: true,
    blocks: [{ type: 'paragraph', style: 'Heading 1', text: '产业趋势' }]
  });
  expect((composed.metadata.blocks as Block[]).find((b) => b.text === '产业趋势')?.style).toBe(
    'Heading1'
  );
  expect(xml(composed.document, 'word/styles.xml')).toBe(xml(original, 'word/styles.xml'));
  const inserted = engine.apply(composed.document, [
    { type: 'insertParagraph', style: 'Heading 2', text: '技术进展' }
  ]);
  expect((inserted.metadata.blocks as Block[]).find((b) => b.text === '技术进展')?.style).toBe(
    'Heading2'
  );
  expect(() =>
    engine.compose(original, {
      kind: 'docx',
      title: '报告',
      blocks: [{ type: 'paragraph', style: 'Unregistered', text: '内容' }]
    })
  ).toThrow('样式映射');
});

it('fits a near-full title and keeps short names and units together on wide draft tables', () => {
  const draft = engine.prepareEditorialDraft(source());
  const title = '关于调整下一季度周末服务网点营业时间安排的试行建议';
  const rows = [
    [
      '网点',
      '到店人数（人次）',
      '成交（单）',
      '收入（元）',
      '商品毛利（元）',
      '当班人工及能耗（元）',
      '扣费后结余（元）',
      '是否达到目标'
    ],
    ['中心店', '150', '35', '2,840', '980', '300', '680', '达到']
  ];
  const compose = (fontSizePt?: number) =>
    engine.compose(draft, {
      kind: 'docx',
      title,
      replaceExisting: true,
      blocks: [
        { type: 'paragraph', text: title, style: 'Title', ...(fontSizePt && { fontSizePt }) },
        { type: 'table', rows }
      ]
    }).metadata.blocks as Block[];
  const blocks = compose();
  expect(blocks[0]?.format.fontSizePt).toBeLessThan(19);
  expect(compose(21)[0]?.format.fontSizePt).toBe(21);
  const widths = blocks.find((block) => block.type === 'table')!.gridWidthsPt!;
  expect(widths[0]).toBeGreaterThanOrEqual(45);
  expect(widths[2]).toBeGreaterThanOrEqual(45);
});

it.each(['compose', 'transact'])(
  'keeps new %s table cells in document table styles with a repeating header',
  (path) => {
    const original = source();
    const result =
      path === 'compose'
        ? engine.compose(original, {
            kind: 'docx',
            title: '实施安排',
            replaceExisting: true,
            blocks: [
              {
                type: 'table',
                rows: [
                  ['阶段', '产出'],
                  ['准备', '资料清单']
                ]
              }
            ]
          })
        : engine.apply(original, [{ type: 'insertTable', rows: 2, columns: 2 }]);
    const cells = (result.metadata.blocks as Block[]).filter((block) => block.type === 'cell');
    expect(cells).toHaveLength(4);
    expect(cells[0]).toMatchObject({
      style: 'TableHeader',
      format: { fontSizePt: 10.5, bold: true, firstLineChars: 0 }
    });
    expect(cells[2]).toMatchObject({
      style: 'TableText',
      format: { fontSizePt: 10.5, firstLineChars: 0, spaceAfterPt: 0 }
    });
    expect(xml(result.document, 'word/document.xml')).toContain('<w:tblStyle w:val="ThemeTable"/>');
    expect(xml(result.document, 'word/document.xml')).toContain('<w:tblHeader/>');
    expect(xml(result.document, 'word/styles.xml')).toBe(xml(original, 'word/styles.xml'));
    expect(xml(result.document, 'word/footer1.xml')).toBe(xml(original, 'word/footer1.xml'));
  }
);

it('preserves body indentation and heading separation through create-plan and later appends', () => {
  const first = engine.compose(source(), {
    kind: 'docx',
    title: '进展检查',
    replaceExisting: true,
    blocks: [{ type: 'paragraph', text: '先确认可验收的结果。' }]
  });
  const result = engine.apply(first.document, [
    { type: 'insertParagraph', style: 'Heading1', text: '检查交付物' },
    { type: 'insertParagraph', text: '再核对验收依据与依赖。' }
  ]);
  const blocks = result.metadata.blocks as Block[];
  expect(blocks.find((block) => block.style === 'Title')?.format).toMatchObject({
    fontSizePt: 18,
    align: 'center',
    firstLineChars: 0
  });
  for (const text of ['先确认可验收的结果。', '再核对验收依据与依赖。'])
    expect(blocks.find((block) => block.text === text)?.format).toMatchObject({
      firstLineChars: 2,
      lineSpacingRule: 'exact',
      lineSpacingPt: 20,
      spaceAfterPt: 0
    });
  expect(blocks.find((block) => block.style === 'Heading1')?.format).toMatchObject({
    firstLineChars: 0,
    bold: true,
    spaceBeforePt: 12,
    spaceAfterPt: 6
  });
});

it.each(['compose', 'transact'])(
  'fits %s draft tables to text while keeping the original figures and subsequent edits stable',
  (path) => {
    const draft = engine.prepareEditorialDraft(source());
    const rows = [
      ['时段', '净额（元）', '原因', '复核日'],
      ['上午', '+1,380', '两个网点延长服务时间，产生额外人力成本。', '12月11日'],
      ['下午', '−60', '补录一张退货单。', '12月14日'],
      ['晚间', '待核', '尚未结账。', '12月15日']
    ];
    const plan = {
      kind: 'docx',
      title: '当日收支',
      replaceExisting: true,
      blocks: [{ type: 'paragraph', style: 'Title', text: '收支差异说明', align: 'center' }]
    };
    const blank = engine.apply(engine.compose(draft, plan).document, [
      { type: 'insertTable', rows: rows.length, columns: rows[0]!.length }
    ]);
    const edit = (blocks: Block[], values: string[]) =>
      blocks
        .filter((block) => block.type === 'cell')
        .map((cell, index) => ({
          type: 'setTextBody',
          blockId: cell.blockId,
          text: values[index]
        }));
    const result =
      path === 'compose'
        ? engine.compose(draft, { ...plan, blocks: [...plan.blocks, { type: 'table', rows }] })
        : engine.apply(blank.document, edit(blank.metadata.blocks as Block[], rows.flat()));
    const blocks = result.metadata.blocks as Block[];
    expect(blocks.filter((block) => block.style === 'Title')).toEqual([
      expect.objectContaining({
        text: '收支差异说明',
        format: expect.objectContaining({ align: 'center' })
      })
    ]);
    expect(blocks.filter((block) => block.type === 'cell').map((cell) => cell.text)).toEqual(
      rows.flat()
    );
    const table = blocks.find((block) => block.type === 'table')!;
    expect(table.cells?.[0]).toMatchObject({ background: 'E5EDF2', cellMarginPt: 6 });
    expect(table.cells?.[4]?.background).toBeUndefined();
    const widths = table.gridWidthsPt!;
    expect(widths[2]).toBeGreaterThan(widths[1]! * 2);
    expect(widths[3]).toBeGreaterThan(60);
    for (const text of ['净额（元）', '+1,380', '−60'])
      expect(blocks.find((block) => block.text === text)?.format.align).toEqual('right');
    expect(blocks.find((block) => block.text === '复核日')?.format).toMatchObject({
      align: 'left',
      keepNext: true
    });
    const doc = xml(result.document, 'word/document.xml');
    expect(doc).toContain('<w:tblHeader/>');
    expect(doc.match(/<w:cantSplit\/>/g)).toHaveLength(rows.length);
    const changed = engine.apply(
      result.document,
      edit(
        blocks,
        rows.flat().map((text) => (text.includes('网点') ? '已核对' : text))
      )
    );
    expect(
      (changed.metadata.blocks as Block[]).find((block) => block.type === 'table')?.gridWidthsPt
    ).toEqual(widths);
  }
);

it('inherits template column proportions without copying template cell content', () => {
  const original = readFileSync(
    new URL(
      '../../packages/plugins/src/modules/office/kernel/templates/project-plan.docx',
      import.meta.url
    )
  );
  // The plan's first table has five columns: stage, dates, work, owner and milestone.
  const result = engine.apply(original, [{ type: 'insertTable', rows: 2, columns: 5 }]);
  const grids = xml(result.document, 'word/document.xml').match(/<w:tblGrid>.*?<\/w:tblGrid>/g)!;
  expect(grids.at(-1)).toBe(grids[0]);
  const cells = (result.metadata.blocks as Block[])
    .filter((block) => block.type === 'cell')
    .slice(-10);
  expect(cells.every((cell) => !cell.text)).toBe(true);
  expect(cells[0]?.style).toBe('TableHeader');
  expect(cells[5]?.style).toBe('TableText');
});

it('does not invent template styles for an imported document without a table style set', () => {
  const blank = engine.create('Imported body', 'blank').document;
  const result = engine.apply(blank, [{ type: 'insertTable', rows: 2, columns: 2 }]);
  expect(xml(result.document, 'word/document.xml')).not.toContain('w:val="ThemeTable"');
  expect(xml(result.document, 'word/styles.xml')).toBe(xml(blank, 'word/styles.xml'));
  const cells = (result.metadata.blocks as Block[]).filter((block) => block.type === 'cell');
  expect(cells.every((cell) => cell.format.firstLineChars === 0)).toBe(true);
});
