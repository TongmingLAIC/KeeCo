import { expect, it } from 'vitest';
import { zipFromParts } from '@keeco/office-kernel';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

const engine = new DocxFormatEngine();
const enc = new TextEncoder();
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const p = (id: number, text: string, properties = '') =>
  `<w:p xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" w14:paraId="${id.toString(16).padStart(8, '0')}">${properties}<w:r><w:t>${text}</w:t></w:r></w:p>`;
const source = (body: string) =>
  zipFromParts({
    'word/document.xml': enc.encode(
      `<w:document xmlns:w="${word}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>${body.replaceAll(' xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"', '')}<w:sectPr/></w:body></w:document>`
    ),
    'word/styles.xml': enc.encode(
      `<w:styles xmlns:w="${word}"><w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:styleId="Heading"><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Normal" w:default="1"><w:rPr><w:i/><w:sz w:val="24"/></w:rPr></w:style></w:styles>`
    ),
    'custom/untouched.xml': enc.encode('<keep/>')
  });
const ranges = [
  { blockId: 'p1', start: 2, end: 5, expectedText: '前😀选中文字' },
  { blockId: 'p2', start: 0, end: 2, expectedText: '中间' },
  { blockId: 'p3', start: 0, end: 2, expectedText: '删除后😀' }
];
// The first range reaches its paragraph end: Unicode scalar length is six.
ranges[0]!.end = 6;

it('deletes the exact scalar selection and paragraph breaks while retaining both unselected fragments and tail style', () => {
  const original = source(
    p(1, '前😀选中文字', '<w:pPr><w:pStyle w:val="Heading"/><w:jc w:val="center"/></w:pPr>') +
      p(2, '中间') +
      p(3, '删除后😀') +
      p(4, '范围外')
  );
  const saved = engine.apply(original, [{ type: 'deleteParagraphRange', ranges }]);
  const blocks = saved.metadata.blocks as {
    blockId: string;
    text: string;
    format: Record<string, unknown>;
    runs: { text: string; format: Record<string, unknown> }[];
  }[];
  expect(blocks.map((b) => [b.blockId, b.text])).toEqual([
    ['p1', '前😀后😀'],
    ['p4', '范围外']
  ]);
  expect(blocks[0]!.format.align).toBe('center');
  const tail = blocks[0]!.runs.find((run) => run.text === '后😀')!;
  expect(tail.format).toMatchObject({ bold: false, italic: true, fontSizePt: 12 });
  const archive = new OoxmlPackage(saved.document);
  expect(archive.part('custom/untouched.xml')).toEqual(
    new OoxmlPackage(original).part('custom/untouched.xml')
  );
  expect(archive.part('word/styles.xml')).toEqual(
    new OoxmlPackage(original).part('word/styles.xml')
  );
});

it('supports empty intermediate paragraphs and deletion of only the paragraph boundary', () => {
  const original = source(p(1, '头') + p(2, '') + p(3, '尾'));
  const saved = engine.apply(original, [
    {
      type: 'deleteParagraphRange',
      ranges: [
        { blockId: 'p1', start: 1, end: 1, expectedText: '头' },
        { blockId: 'p2', start: 0, end: 0, expectedText: '' },
        { blockId: 'p3', start: 0, end: 0, expectedText: '尾' }
      ]
    }
  ]);
  expect((saved.metadata.blocks as { text: string }[]).map((b) => b.text)).toEqual(['头尾']);
});

it('rejects stale, omitted, reversed, partial-interior and structural-object ranges atomically', () => {
  const original = source(p(1, '前😀选中文字') + p(2, '中间') + p(3, '删除后😀'));
  for (const bad of [
    ranges.slice(0, 2).map((r, i) => (i ? { ...r, start: 1 } : r)),
    [ranges[0], ranges[2]],
    [...ranges].reverse(),
    ranges.map((r, i) => (i ? r : { ...r, expectedText: '过期' }))
  ])
    expect(() => engine.apply(original, [{ type: 'deleteParagraphRange', ranges: bad }])).toThrow();
  const table = source(
    p(1, '前😀选中文字') +
      '<w:tbl><w:tr><w:tc>' +
      p(2, '中间') +
      '</w:tc></w:tr></w:tbl>' +
      p(3, '删除后😀')
  );
  expect(() => engine.apply(table, [{ type: 'deleteParagraphRange', ranges }])).toThrow();
  const bookmark = source(
    p(1, '前😀选中文字') +
      p(2, '中间', '<w:bookmarkStart w:id="1" w:name="keep"/>') +
      p(3, '删除后😀')
  );
  expect(() => engine.apply(bookmark, [{ type: 'deleteParagraphRange', ranges }])).toThrow();
  expect(
    (engine.inspect(original).metadata.blocks as { text: string }[]).map((b) => b.text)
  ).toEqual(ranges.map((r) => r.expectedText));
});

it('replaces a three-paragraph selection with multiline text and keeps unselected runs and native paragraph identities', () => {
  const original = source(
    p(1, '前😀选中文字', '<w:pPr><w:pStyle w:val="Heading"/><w:jc w:val="center"/></w:pPr>') +
      p(2, '中间') +
      p(3, '删除后😀') +
      p(4, '范围外')
  );
  const saved = engine.apply(original, [
    { type: 'replaceParagraphRange', ranges, text: '新😀\n\n末行' }
  ]);
  const blocks = saved.metadata.blocks as {
    blockId: string;
    text: string;
    format: Record<string, unknown>;
    runs: { text: string; format: Record<string, unknown> }[];
  }[];
  expect(blocks.map((b) => [b.blockId, b.text])).toEqual([
    ['p1', '前😀新😀'],
    ['p5', ''],
    ['p6', '末行后😀'],
    ['p4', '范围外']
  ]);
  expect(blocks.slice(0, 3).every((b) => b.format.align === 'center')).toBe(true);
  expect(blocks[2]!.runs.find((run) => run.text === '后😀')!.format).toMatchObject({
    bold: false,
    italic: true,
    fontSizePt: 12
  });
  expect(new OoxmlPackage(saved.document).part('custom/untouched.xml')).toEqual(
    new OoxmlPackage(original).part('custom/untouched.xml')
  );
});

it('supports single-line replacement and trailing newline without losing the preserved tail', () => {
  const original = source(p(1, '前😀选中文字') + p(2, '中间') + p(3, '删除后😀'));
  for (const [text, expected] of [
    ['替换', ['前😀替换后😀']],
    ['新\n', ['前😀新', '后😀']],
    ['\n新', ['前😀', '新后😀']]
  ] as const) {
    const saved = engine.apply(original, [{ type: 'replaceParagraphRange', ranges, text }]);
    expect((saved.metadata.blocks as { text: string }[]).map((b) => b.text)).toEqual(expected);
  }
  for (const text of ['\u0000'])
    expect(() =>
      engine.apply(original, [{ type: 'replaceParagraphRange', ranges, text }])
    ).toThrow();
  for (const text of ['x'.repeat(65537), '\n'.repeat(1000)])
    expect(() =>
      engine.apply(original, [{ type: 'replaceParagraphRange', ranges, text }])
    ).not.toThrow();
  expect(() => engine.apply(original, [{ type: 'replaceParagraphRange', ranges }])).toThrow();
});
