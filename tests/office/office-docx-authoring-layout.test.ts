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
type Block = { type: string; text?: string; style?: string; format: Record<string, unknown> };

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
      lineSpacingPercent: (20 / 12) * 100,
      spaceAfterPt: 0
    });
  expect(blocks.find((block) => block.style === 'Heading1')?.format).toMatchObject({
    firstLineChars: 0,
    bold: true,
    spaceBeforePt: 12,
    spaceAfterPt: 6
  });
});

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
