import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeGenerationProgress } from './OfficeGenerationProgress';
import {
  officeGenerationReceipt,
  officeGenerationReference,
  type OfficeGeneration
} from './officeGeneration';
import {
  parseSheetClipboard,
  sheetPaste,
  sheetRange,
  sheetReferenceRange
} from './officeSheetEditing';
import { SlideShow as OfficeSlideShow } from '@keeco/components/advanced/SlideShow';
import { OfficeWordText } from './OfficeWordText';
import { officeWordPages } from './OfficeWordTools';

afterEach(cleanup);
const generation: OfficeGeneration = {
  id: 'generation-one',
  title: '经营汇报',
  format: 'pptx',
  status: 'generating',
  completedPages: 1,
  pages: [
    {
      title: '经营目标',
      purpose: '介绍本季度目标',
      status: 'completed',
      slideId: 'slide-1',
      version: 3,
      steps: [
        {
          key: 'content',
          label: '生成页面内容',
          detail: '收入增长 20%\n扩大客户覆盖',
          completed: true
        },
        {
          key: 'validation',
          label: '校验本页结果',
          detail: '原生对象覆盖校验通过',
          completed: true
        }
      ]
    },
    { title: '行动方案', purpose: '明确实施路径和负责人', status: 'pending' }
  ]
};

it('shows the actual per-page process, completed preview and pending work', () => {
  const open = vi.fn();
  render(<OfficeGenerationProgress generation={generation} running onOpenPage={open} />);
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1');
  expect(screen.queryByText('原生对象覆盖校验通过')).toBeNull();
  expect(screen.getByText('正在生成页面…')).toBeTruthy();
  expect(screen.getByText(/收入增长 20%/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '打开第 1 页' }));
  expect(open).toHaveBeenCalledWith(generation.pages[0], 0);
  expect(screen.queryByRole('button', { name: '打开第 2 页' })).toBeNull();
});

it('names an unknown generation page layout in Chinese instead of leaking its id', () => {
  render(
    <OfficeGenerationProgress
      generation={{
        ...generation,
        pages: [
          {
            title: '封面',
            purpose: '开场',
            status: 'pending',
            layout: 'future-layout'
          }
        ]
      }}
    />
  );
  const text = document.body.textContent ?? '';
  expect(text).toContain('版式：其他版式');
  expect(text).not.toContain('future-layout');
});

it('confirms the whole-document restore and uses the recorded pre-generation version', async () => {
  const restore = vi.fn(async () => true);
  const view = render(
    <OfficeGenerationProgress generation={{ ...generation, baseVersion: 4 }} onRestore={restore} />
  );
  fireEvent.click(screen.getByRole('button', { name: '撤回到生成前' }));
  expect(screen.getByRole('dialog').textContent).toContain('手动修改');
  expect(restore).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '撤回' }));
  await waitFor(() => expect(restore).toHaveBeenCalledWith(4));
  view.rerender(
    <OfficeGenerationProgress
      generation={{ ...generation, baseVersion: 4, status: 'completed' }}
      onRestore={restore}
    />
  );
  expect(screen.queryByRole('button', { name: '撤回到生成前' })).toBeNull();
});

it('never invents completion from malformed or inconsistent generation receipts', () => {
  expect(
    officeGenerationReceipt({ documentId: 'doc', generation: { ...generation, completedPages: 2 } })
  ).toBeUndefined();
  expect(officeGenerationReceipt('已生成 2 页')).toBeUndefined();
  const receipt = officeGenerationReceipt(
    JSON.stringify({
      documentId: 'doc',
      version: 3,
      digest: 'digest',
      generation,
      result: { generatedPage: 1 }
    })
  );
  expect(receipt?.pageIndex).toBe(1);
  expect(receipt?.generation.pages[0]?.steps).toHaveLength(2);
});

it('retains the first page and identifies the unfinished page after failure', () => {
  render(<OfficeGenerationProgress generation={generation} pageIndex={2} failed />);
  expect(screen.getByText('生成未完成')).toBeTruthy();
  expect(screen.getByText(/已经保存的页面仍然保留/)).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1');
});

it('keeps an emptied outline editable after its generated pages are deleted', () => {
  const empty: OfficeGeneration = {
    ...generation,
    pages: [],
    completedPages: 0,
    status: 'planned'
  };
  const edit = vi.fn();
  expect(
    officeGenerationReceipt({ documentId: 'doc', generation: empty })?.generation.pages
  ).toEqual([]);
  expect(
    officeGenerationReference({
      documentId: 'doc',
      version: 4,
      generationRef: {
        id: empty.id,
        title: empty.title,
        format: empty.format,
        completedPages: 0,
        totalPages: 0
      }
    })?.totalPages
  ).toBe(0);
  render(<OfficeGenerationProgress generation={empty} onEditOutline={edit} />);
  expect(screen.getByText('大纲中暂无内容页，可编辑大纲后继续生成。')).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('0');
  expect(screen.getByRole('progressbar').querySelector('span')?.style.width).toBe('0%');
  fireEvent.click(screen.getByRole('button', { name: '编辑大纲' }));
  expect(edit).toHaveBeenCalledOnce();
});

it('keeps the document canvas available while allowing all page details to expand', () => {
  render(<OfficeGenerationProgress generation={generation} compact />);
  const toggle = screen.getByRole('button', { name: '展开逐页进度' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('list')).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByRole('button', { name: '收起逐页进度' }).getAttribute('aria-expanded')).toBe(
    'true'
  );
  expect(screen.getByText('经营目标')).toBeTruthy();
});

it('pastes a quoted spreadsheet rectangle atomically without losing identifiers', () => {
  expect(parseSheetClipboard('姓名\t备注\n甲\t"包含\t制表符\n和换行"\n')).toEqual([
    ['姓名', '备注'],
    ['甲', '包含\t制表符\n和换行']
  ]);
  const pasted = sheetPaste('s1', 'Z9', '00123\t42\n1234567890123456\t=SUM(A1:A3)');
  expect(pasted.range).toBe('Z9:AA10');
  expect(pasted.command.values).toEqual([
    ['00123', 42],
    ['1234567890123456', '=SUM(A1:A3)']
  ]);
  expect(pasted.values['cell:s1:AA10']).toBe('=SUM(A1:A3)');
  expect(() => sheetPaste('s1', 'XFD1048576', '1\t2')).toThrow(/超出/);
  expect(() => parseSheetClipboard('"missing end')).toThrow(/引号/);
  expect(sheetRange('D5:B2')?.address).toBe('B2:D5');
  expect(sheetRange('A1:XFD1048576')).toBeUndefined();
  expect(sheetReferenceRange('A1:XFD1048576')?.address).toBe('A1:XFD1048576');
  expect(sheetReferenceRange('A1:XFE1048576')).toBeUndefined();
});

it('renders rich Word runs safely and emits plain text edits', () => {
  const change = vi.fn();
  render(
    <OfficeWordText
      label="第 1 段"
      block={{
        blockId: 'p1',
        type: 'paragraph',
        text: '标题正文',
        runs: [
          { text: '标题', format: { bold: true } },
          { text: '正文', format: { italic: true } }
        ]
      }}
      value="标题正文"
      className=""
      style={{}}
      disabled={false}
      onFocus={() => {}}
      onRange={() => {}}
      onChange={change}
    />
  );
  const textbox = screen.getByRole('textbox', { name: '编辑第 1 段' });
  expect(textbox.querySelectorAll('span')).toHaveLength(2);
  expect(textbox.querySelector('span')?.style.fontWeight).toBe('700');
  textbox.textContent = '<script>普通文字</script>';
  fireEvent.input(textbox);
  expect(change).toHaveBeenCalledWith('<script>普通文字</script>', undefined);
  expect(textbox.querySelector('script')).toBeNull();
  expect(
    officeWordPages([
      { blockId: 'p1', type: 'paragraph' },
      { blockId: 'p2', type: 'paragraph', pageBreakBefore: true }
    ])
  ).toHaveLength(2);
});

it('presents native slides with keyboard navigation and speaker notes', async () => {
  const close = vi.fn();
  const renderSlide = vi.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"/>');
  render(
    <OfficeSlideShow
      slides={[
        { slideId: 'one', elements: [], notes: '开场说明' },
        { slideId: 'two', elements: [], notes: '结论说明' }
      ]}
      initialIndex={0}
      renderSlide={renderSlide}
      onClose={close}
    />
  );
  await screen.findByAltText('放映第 1 页');
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' });
  await screen.findByAltText('放映第 2 页');
  fireEvent.click(screen.getByRole('button', { name: '显示演讲者备注' }));
  expect(screen.getByText('结论说明')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
});
