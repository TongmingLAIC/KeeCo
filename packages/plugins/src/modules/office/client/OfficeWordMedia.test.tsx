import { cleanup, render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfficeWordTable } from './OfficeWordTable';
import { OfficeWordText } from './OfficeWordText';
import { OfficeWordImage } from './OfficeWordImage';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type DocxBlock, type OfficeDocument } from '@keeco/shared/api/types/office';

vi.mock('@keeco/plugins/documents/client/api/office', () => ({ invokeOffice: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:verified-image');
      static revokeObjectURL = vi.fn();
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('renders native row/column spans and nested cells without empty continuation cells or duplicate paragraphs', () => {
  const cells = ['合并标题', '同一时间', '环节', '说明', '后续环节'].map(
    (text, index): DocxBlock => ({ blockId: `p${index + 1}`, type: 'cell', table: 't1', text })
  );
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 3,
    columns: 3,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 3,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      },
      {
        row: 1,
        column: 0,
        rowSpan: 2,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p2' }]
      },
      {
        row: 1,
        column: 1,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p3' }]
      },
      {
        row: 1,
        column: 2,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p4' }]
      },
      {
        row: 2,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        mergedInto: { row: 1, column: 0 },
        children: [{ type: 'paragraph', blockId: 'p7' }]
      },
      {
        row: 2,
        column: 1,
        rowSpan: 1,
        columnSpan: 2,
        children: [
          { type: 'paragraph', blockId: 'p5' },
          { type: 'table', blockId: 't2' }
        ]
      }
    ]
  };
  const nested: DocxBlock = {
    blockId: 't2',
    type: 'table',
    parentTable: 't1',
    rows: 1,
    columns: 1,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p6' }]
      }
    ]
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[
        ...cells,
        table,
        nested,
        { blockId: 'p6', type: 'cell', table: 't2', text: '内表原文' },
        {
          blockId: 'p7',
          type: 'cell',
          table: 't1',
          text: '',
          images: [
            {
              imageId: 'rId1',
              textOffset: 0,
              alt: '续格原件图片',
              placement: 'inline',
              previewable: true
            }
          ]
        }
      ]}
      renderParagraph={(block) => (
        <p key={block.blockId}>{block.images?.length ? '续格原件图片' : block.text}</p>
      )}
    />
  );
  expect(screen.getByText('合并标题').closest('td')?.colSpan).toBe(3);
  expect(screen.getByText('同一时间').closest('td')?.rowSpan).toBe(2);
  const outer = screen.getAllByRole('table')[0] as HTMLTableElement;
  expect(outer.rows[2]!.cells).toHaveLength(1);
  expect(screen.getAllByText('内表原文')).toHaveLength(1);
  expect(screen.getByText('续格原件图片').closest('td')).toBe(
    screen.getByText('同一时间').closest('td')
  );
  expect(within(outer.rows[2]!.cells[0]!).getByRole('table')).toBeTruthy();
});

it('keeps unsupported embedded objects read-only without losing their native text offsets', () => {
  const block: DocxBlock = {
    blockId: 'p1',
    type: 'paragraph',
    text: '前😀后',
    editable: false,
    images: [
      { imageId: 'rId1', textOffset: 2, alt: '书本', placement: 'inline', previewable: true }
    ]
  };
  const change = vi.fn();
  const { container } = render(
    <OfficeWordText
      block={block}
      value={block.text!}
      label="图文段落"
      className=""
      style={{}}
      disabled
      onFocus={() => {}}
      onChange={change}
      onRange={() => {}}
      renderImage={(image) => <img alt={image.alt} />}
    />
  );
  const image = screen.getByAltText('书本');
  expect(
    screen.getByText('前😀').compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(
    image.compareDocumentPosition(screen.getByText('后')) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(container.querySelector('[contenteditable="true"]')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

it('edits text before and after a native image independently and retains both DOM editors and the picture during composition', () => {
  const segmentChanged = vi.fn(),
    flattened = vi.fn(),
    rangeChanged = vi.fn();
  const block: DocxBlock = {
    blockId: 'p2',
    type: 'paragraph',
    text: '图前😀图后',
    textSegments: ['图前😀', '图后'],
    editable: true,
    images: [
      { imageId: 'rId1', textOffset: 3, alt: '原件书本', placement: 'inline', previewable: true }
    ]
  };
  function Editing() {
    const [values, setValues] = useState(block.textSegments!);
    return (
      <OfficeWordText
        block={block}
        label="第 2 段"
        className=""
        style={{}}
        disabled={false}
        value={values.join('')}
        segmentValues={values}
        onFocus={() => {}}
        onChange={flattened}
        onRange={rangeChanged}
        renderImage={(image) => <img alt={image.alt} />}
        onSegmentChange={(index, value) => {
          segmentChanged(index, value);
          setValues((current) => current.map((text, at) => (at === index ? value : text)));
        }}
      />
    );
  }
  render(<Editing />);
  const before = screen.getByRole('textbox', { name: '编辑第 2 段 · 图片前文字' });
  const after = screen.getByRole('textbox', { name: '编辑第 2 段 · 图片后文字' });
  const picture = screen.getByAltText('原件书本');
  fireEvent.compositionStart(before);
  before.textContent = '人工图前😀';
  fireEvent.input(before, { isComposing: true });
  fireEvent.compositionEnd(before);
  after.textContent = '人工图后';
  fireEvent.input(after);
  expect(segmentChanged.mock.calls).toEqual([
    [0, '人工图前😀'],
    [1, '人工图后']
  ]);
  expect(flattened).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox', { name: '编辑第 2 段 · 图片前文字' })).toBe(before);
  expect(screen.getByRole('textbox', { name: '编辑第 2 段 · 图片后文字' })).toBe(after);
  expect(screen.getByAltText('原件书本')).toBe(picture);
  const range = document.createRange();
  range.setStart(after.firstChild!, 1);
  range.setEnd(after.firstChild!, 3);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(after);
  expect(rangeChanged).toHaveBeenLastCalledWith({ start: 6, count: 2 });
  const crossImage = document.createRange();
  crossImage.setStart(before.firstChild!, 1);
  crossImage.setEnd(after.firstChild!, 2);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(crossImage);
  expect(fireEvent.keyDown(after, { key: 'Backspace', cancelable: true })).toBe(false);
  expect(screen.getByAltText('原件书本')).toBe(picture);
});

const identity = { documentId: 'word', version: 1, digest: 'original' };
const image = {
  imageId: 'rIdBook',
  textOffset: 0,
  alt: '书本原件',
  widthPt: 200,
  heightPt: 100,
  placement: 'inline' as const,
  previewable: true
};
const preview = (): OfficeDocument => ({
  ...identity,
  format: 'docx',
  result: {
    imageBytes: new Uint8Array([1, 2, 3]),
    imageMediaType: 'image/png'
  }
});

it('uses verified native image bytes and releases the object URL when leaving the document', async () => {
  vi.mocked(invokeOffice).mockResolvedValue(preview());
  const mounted = render(<OfficeWordImage document={identity} blockId="p2" image={image} />);
  await screen.findByAltText('书本原件');
  expect(invokeOffice).toHaveBeenCalledWith(
    'render',
    {
      documentId: 'word',
      targetVersion: 1,
      target: { blockId: 'p2', imageId: 'rIdBook' }
    },
    undefined,
    expect.any(AbortSignal)
  );
  mounted.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:verified-image');
});

it('aborts in-flight embedded image requests on unmount and ignores late responses', async () => {
  let finish!: (view: OfficeDocument) => void;
  let passedSignal: AbortSignal | undefined;
  const read = vi.fn(
    (_target: { blockId: string; imageId: string }, signal?: AbortSignal) =>
      new Promise<OfficeDocument>((resolve) => {
        passedSignal = signal;
        finish = resolve;
      })
  );
  const mounted = render(
    <OfficeWordImage document={identity} blockId="p2" image={image} read={read} />
  );
  await waitFor(() => expect(passedSignal).toBeDefined());
  expect(passedSignal?.aborted).toBe(false);
  mounted.unmount();
  expect(passedSignal?.aborted).toBe(true);
  finish(preview());
  await Promise.resolve();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('pins snapshot image reads to the supplied reader and refuses a newer revision image', async () => {
  const read = vi.fn(async () => ({ ...preview(), version: 2 }));
  render(<OfficeWordImage document={identity} blockId="p2" image={image} read={read} />);
  await screen.findByText('此图片暂时无法预览，原件已保留。');
  expect(screen.queryByRole('img')).toBeNull();
  expect(invokeOffice).not.toHaveBeenCalled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('shows a preserved-object placeholder without following external image relationships', async () => {
  render(
    <OfficeWordImage
      document={identity}
      blockId="p2"
      image={{ ...image, previewable: false, reason: 'external' }}
    />
  );
  await waitFor(() => expect(screen.getByText('外链图片未加载，原件已保留。')).toBeTruthy());
  expect(invokeOffice).not.toHaveBeenCalled();
});

it('pads a table cell by its native inner margin', () => {
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 1,
    columns: 1,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        cellMarginPt: 5,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      }
    ]
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[{ blockId: 'p1', type: 'cell', table: 't1', text: '留白' }, table]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  expect((screen.getByText('留白').closest('td') as HTMLTableCellElement).style.padding).toBe(
    '5pt'
  );
});

it('pads a table cell by the table cell margins when it sets none', () => {
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 1,
    columns: 2,
    cellMarginsPt: { top: 1, right: 2, bottom: 3, left: 4 },
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      },
      // A cell with its own margin keeps it instead of the table default.
      {
        row: 0,
        column: 1,
        rowSpan: 1,
        columnSpan: 1,
        cellMarginPt: 6,
        children: [{ type: 'paragraph', blockId: 'p2' }]
      }
    ]
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[
        { blockId: 'p1', type: 'cell', table: 't1', text: '继承' },
        { blockId: 'p2', type: 'cell', table: 't1', text: '自有' },
        table
      ]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  expect((screen.getByText('继承').closest('td') as HTMLTableCellElement).style.padding).toBe(
    '1pt 2pt 3pt 4pt'
  );
  expect((screen.getByText('自有').closest('td') as HTMLTableCellElement).style.padding).toBe(
    '6pt'
  );
});

it('shrinks fit-text cell type and frames a boxed cell in the ink colour', () => {
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 1,
    columns: 2,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        fitText: true,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      },
      {
        row: 0,
        column: 1,
        rowSpan: 1,
        columnSpan: 1,
        border: 'box',
        children: [{ type: 'paragraph', blockId: 'p2' }]
      }
    ]
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[
        { blockId: 'p1', type: 'cell', table: 't1', text: '收缩文字' },
        { blockId: 'p2', type: 'cell', table: 't1', text: '框线单元格' },
        table
      ]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  const fit = screen.getByText('收缩文字').closest('td') as HTMLTableCellElement;
  expect(fit.style.fontSize).toBe('0.85em');
  const boxed = screen.getByText('框线单元格').closest('td') as HTMLTableCellElement;
  expect(boxed.style.border).toContain('solid');
});

it('places a Word table by its alignment and indent', () => {
  const build = (align: 'left' | 'center' | 'right', indentPt?: number): DocxBlock => ({
    blockId: 't1',
    type: 'table',
    rows: 1,
    columns: 1,
    align,
    ...(indentPt !== undefined ? { indentPt } : {}),
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      }
    ]
  });
  const blocks = (table: DocxBlock) => [
    { blockId: 'p1', type: 'cell', table: 't1', text: '表' } as DocxBlock,
    table
  ];
  const renderTable = (table: DocxBlock) =>
    render(
      <OfficeWordTable
        table={table}
        blocks={blocks(table)}
        renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
      />
    );

  renderTable(build('left', 36));
  const left = screen.getByRole('table') as HTMLTableElement;
  expect(left.style.marginLeft).toBe('36pt');
  cleanup();

  renderTable(build('center'));
  const center = screen.getByRole('table') as HTMLTableElement;
  expect(center.style.marginLeft).toBe('auto');
  expect(center.style.marginRight).toBe('auto');
  cleanup();

  renderTable(build('right', 18));
  const right = screen.getByRole('table') as HTMLTableElement;
  expect(right.style.marginLeft).toBe('auto');
  expect(right.style.marginRight).toBe('18pt');
});

it('sizes a Word table by its percent or full width, not only its fixed width', () => {
  const build = (width: Partial<DocxBlock>): DocxBlock => ({
    blockId: 't1',
    type: 'table',
    rows: 1,
    columns: 1,
    ...width,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      }
    ]
  });
  const renderTable = (table: DocxBlock) =>
    render(
      <OfficeWordTable
        table={table}
        blocks={[{ blockId: 'p1', type: 'cell', table: 't1', text: '表' } as DocxBlock, table]}
        renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
      />
    );

  renderTable(build({ widthPercent: 75 }));
  expect((screen.getByRole('table') as HTMLTableElement).style.width).toBe('75%');
  cleanup();

  renderTable(build({ widthMode: 'full' }));
  expect((screen.getByRole('table') as HTMLTableElement).style.width).toBe('100%');
  cleanup();

  renderTable(build({ widthPt: 220 }));
  expect((screen.getByRole('table') as HTMLTableElement).style.width).toBe('220pt');
});

it('repeats a leading header row and keeps a cantSplit row on one page', () => {
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 3,
    columns: 1,
    rowStyles: [
      { row: 0, repeatHeader: true },
      { row: 2, cantSplit: true }
    ],
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p0' }]
      },
      {
        row: 1,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      },
      {
        row: 2,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p2' }]
      }
    ]
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[
        { blockId: 'p0', type: 'cell', table: 't1', text: '表头' },
        { blockId: 'p1', type: 'cell', table: 't1', text: '中' },
        { blockId: 'p2', type: 'cell', table: 't1', text: '尾' },
        table
      ]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  const thead = document.querySelector('thead') as HTMLElement;
  expect(thead).not.toBeNull();
  expect(thead.textContent).toContain('表头');
  const bodyRows = Array.from(document.querySelectorAll('tbody tr')) as HTMLElement[];
  expect(bodyRows).toHaveLength(2);
  expect(bodyRows[1]!.style.breakInside).toBe('avoid');
});

it('lets a Word table size its columns to content when it is autofit', () => {
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 1,
    columns: 1,
    autofit: true,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      }
    ]
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[{ blockId: 'p1', type: 'cell', table: 't1', text: '自适应' }, table]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  expect((screen.getByRole('table') as HTMLTableElement).style.tableLayout).toBe('auto');
});

it('paints the native table fill behind cells that have no shading of their own', () => {
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 1,
    columns: 2,
    background: 'ffeeaa',
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      },
      {
        row: 0,
        column: 1,
        rowSpan: 1,
        columnSpan: 1,
        background: '3366cc',
        children: [{ type: 'paragraph', blockId: 'p2' }]
      }
    ]
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[
        { blockId: 'p1', type: 'cell', table: 't1', text: '透出' },
        { blockId: 'p2', type: 'cell', table: 't1', text: '自填' },
        table
      ]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  expect((screen.getByRole('table') as HTMLTableElement).style.background).toBe(
    'rgb(255, 238, 170)'
  );
  expect((screen.getByText('透出').closest('td') as HTMLTableCellElement).style.background).toBe(
    ''
  );
  expect((screen.getByText('自填').closest('td') as HTMLTableCellElement).style.background).toBe(
    'rgb(51, 102, 204)'
  );
});

it('gives a table row its stored trHeight, but not when the rule is auto', () => {
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 2,
    columns: 1,
    rowStyles: [
      { row: 0, heightPt: 42, heightRule: 'atLeast' },
      { row: 1, heightPt: 20, heightRule: 'auto' }
    ],
    cells: [0, 1].map((row) => ({
      row,
      column: 0,
      rowSpan: 1,
      columnSpan: 1,
      children: [{ type: 'paragraph' as const, blockId: `p${row + 1}` }]
    }))
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[
        { blockId: 'p1', type: 'cell', table: 't1', text: '固定行' },
        { blockId: 'p2', type: 'cell', table: 't1', text: '自动行' },
        table
      ]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  const fixed = screen.getByText('固定行').closest('tr') as HTMLTableRowElement;
  expect(fixed.style.height).toBe('42pt');
  // hRule=auto lets the row size to its text, so no height is pinned.
  const auto = screen.getByText('自动行').closest('tr') as HTMLTableRowElement;
  expect(auto.style.height).toBe('');
});

it('frames a Word table by its direct box or outer border', () => {
  const makeTable = (border: 'box' | 'outer') => ({
    blockId: 't1',
    type: 'table' as const,
    rows: 1,
    columns: 1,
    border,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph' as const, blockId: 'p1' }]
      }
    ]
  });
  const { rerender } = render(
    <OfficeWordTable
      table={makeTable('box')}
      blocks={[{ blockId: 'p1', type: 'cell', table: 't1', text: '框线' }, makeTable('box')]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  // box inks every cell edge.
  const boxed = screen.getByText('框线').closest('td') as HTMLTableCellElement;
  expect(boxed.style.border).toBe('1px solid');
  rerender(
    <OfficeWordTable
      table={makeTable('outer')}
      blocks={[{ blockId: 'p1', type: 'cell', table: 't1', text: '框线' }, makeTable('outer')]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  // outer clears the cell edges and frames the table instead.
  const outer = screen.getByText('框线').closest('td') as HTMLTableCellElement;
  expect(outer.style.borderStyle).toBe('none');
  const table = screen.getByRole('table') as HTMLTableElement;
  expect(table.style.border).toBe('1px solid');
});

it('defaults a Word table cell to top alignment and keeps an explicit vAlign', () => {
  const table: DocxBlock = {
    blockId: 't1',
    type: 'table',
    rows: 1,
    columns: 2,
    cells: [
      {
        row: 0,
        column: 0,
        rowSpan: 1,
        columnSpan: 1,
        children: [{ type: 'paragraph', blockId: 'p1' }]
      },
      {
        row: 0,
        column: 1,
        rowSpan: 1,
        columnSpan: 1,
        verticalAlign: 'middle',
        children: [{ type: 'paragraph', blockId: 'p2' }]
      }
    ]
  };
  render(
    <OfficeWordTable
      table={table}
      blocks={[
        { blockId: 'p1', type: 'cell', table: 't1', text: '默认' },
        { blockId: 'p2', type: 'cell', table: 't1', text: '居中' },
        table
      ]}
      renderParagraph={(block) => <p key={block.blockId}>{block.text}</p>}
    />
  );
  // Word's default cell alignment is top; absent vAlign must not fall back to
  // the browser default of middle.
  expect((screen.getByText('默认').closest('td') as HTMLTableCellElement).style.verticalAlign).toBe(
    'top'
  );
  // An explicit vAlign still wins.
  expect((screen.getByText('居中').closest('td') as HTMLTableCellElement).style.verticalAlign).toBe(
    'middle'
  );
});
