import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordInsertPanel, wordInsertItems } from './OfficeWordInsertMenu';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';
import { OfficeWordTools } from './OfficeWordTools';
import type { OfficeSession } from './useOfficeSession';

afterEach(cleanup);
const session = {
  values: {},
  staged: {},
  run: vi.fn(),
  stage: vi.fn(),
  document: { documentId: 'word', result: { inspect: { blocks: [] } } }
} as unknown as OfficeSession;

it('uses the observed insert order in both entry points and keeps unavailable commands inactive', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  const picture = await screen.findByRole('menuitem', { name: '图片' });
  const menu = picture.closest('[role="menu"]') as HTMLElement;
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
  ).toEqual([
    '图片',
    '形状',
    '表格',
    '文本框',
    '链接',
    '书签',
    '符号',
    '批注',
    '分隔线',
    '页眉页脚',
    '分隔符',
    '目录',
    '尾注脚注',
    '题注',
    '页码'
  ]);
  expect(within(menu).getAllByRole('separator')).toHaveLength(1);
  fireEvent.mouseEnter(screen.getByRole('menuitem', { name: /^分隔符/ }));
  const section = await screen.findByRole('menuitem', { name: '下一页分节符' });
  expect(section.getAttribute('aria-disabled')).toBe('true');
  expect(
    within(section.closest('[role="menu"]') as HTMLElement)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
  ).toEqual(['分页符', '分栏符', '下一页分节符', '连续分节符', '偶数页分节符', '奇数页分节符']);
  fireEvent.click(section);
  expect(session.run).not.toHaveBeenCalled();
});

it('opens quick insert submenus without editing and closes nested menus one level at a time', async () => {
  const insert = vi.fn();
  render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({ pageBreakTool: <button onClick={insert}>分页符</button> })}
      />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  const panel = await screen.findByRole('group', { name: '插入文档内容' });
  expect(
    within(panel)
      .getAllByRole('button')
      .map((item) => item.textContent)
  ).toEqual([
    '图片',
    '形状',
    '表格',
    '文本框',
    '链接',
    '书签',
    '符号',
    '批注',
    '分隔线',
    '页眉页脚',
    '分隔符',
    '目录',
    '尾注脚注',
    '题注',
    '页码'
  ]);
  fireEvent.click(within(panel).getByRole('button', { name: '分隔符' }));
  const breaks = await screen.findByRole('group', { name: '分隔符选项' });
  expect(
    (within(breaks).getByRole('button', { name: '分栏符' }) as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.keyDown(within(breaks).getByRole('button', { name: '分页符' }), { key: 'Escape' });
  expect(within(panel).getByRole('button', { name: '分隔符' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  expect(screen.getByRole('button', { name: '插入' }).getAttribute('aria-expanded')).toBe('true');
  fireEvent.keyDown(within(panel).getByRole('button', { name: '分隔符' }), { key: 'Escape' });
  expect(screen.getByRole('button', { name: '插入' }).getAttribute('aria-expanded')).toBe('false');
  expect(insert).not.toHaveBeenCalled();
});

it('enables the column break entry only when its tool is wired in', async () => {
  const columnBreak = vi.fn();
  render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({
          columnBreakTool: <button onClick={columnBreak}>分栏符</button>
        })}
      />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  const panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '分隔符' }));
  const breaks = await screen.findByRole('group', { name: '分隔符选项' });
  const entry = within(breaks).getByRole('button', { name: '分栏符' });
  expect((entry as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(entry);
  expect(columnBreak).toHaveBeenCalledTimes(1);
});

it('enables each section break entry only when its tool is wired in', async () => {
  const nextPage = vi.fn();
  render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({
          sectionBreakTool: { nextPage: <button onClick={nextPage}>下一页分节符</button> }
        })}
      />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  const panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '分隔符' }));
  const breaks = await screen.findByRole('group', { name: '分隔符选项' });
  // The wired entry is live; the un-wired siblings stay disabled.
  const next = within(breaks).getByRole('button', { name: '下一页分节符' });
  expect((next as HTMLButtonElement).disabled).toBe(false);
  expect(
    (within(breaks).getByRole('button', { name: '连续分节符' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect(
    (within(breaks).getByRole('button', { name: '分栏符' }) as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.click(next);
  expect(nextPage).toHaveBeenCalledTimes(1);
});

it('enables the bookmark entry only when a bookmark tool is wired in', async () => {
  const bookmark = vi.fn();
  render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({ bookmarkTool: <button onClick={bookmark}>书签</button> })}
      />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  const panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '书签' }));
  expect(bookmark).toHaveBeenCalledTimes(1);
});

it('puts outline under Page and limits compact Reference to the observed five commands', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^引用/ }));
  const caption = await screen.findByRole('menuitem', { name: '题注' });
  expect(
    within(caption.closest('[role="menu"]') as HTMLElement)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
  ).toEqual(['目录', '插入脚注', '插入尾注', '题注', '定位到脚注尾注']);
  fireEvent.mouseEnter(screen.getByRole('menuitem', { name: /^页面/ }));
  const outline = await screen.findByRole('menuitem', { name: '显示大纲' });
  expect(
    within(outline.closest('[role="menu"]') as HTMLElement)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
  ).toEqual([
    '显示大纲',
    '显示标尺',
    '显示批注',
    '全屏模式',
    '查看全部书签',
    '页面设置',
    '分栏',
    '页码',
    '页眉页脚'
  ]);
  fireEvent.click(outline);
  expect(screen.getByRole('navigation', { name: '文档大纲' })).toBeTruthy();
});

it('enables the divider entry only when a divider tool is supplied', async () => {
  const insert = vi.fn();
  const { rerender } = render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel items={wordInsertItems({})} />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  let panel = await screen.findByRole('group', { name: '插入文档内容' });
  // Without a bound tool the divider stays a disabled placeholder.
  expect(
    (within(panel).getByRole('button', { name: '分隔线' }) as HTMLButtonElement).disabled
  ).toBe(true);

  rerender(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({ dividerTool: <button onClick={insert}>分隔线</button> })}
      />
    </OfficeToolbarPopover>
  );
  panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '分隔线' }));
  expect(insert).toHaveBeenCalledTimes(1);
});

it('enables the footer page number entry only when a page number tool is supplied', async () => {
  const insert = vi.fn();
  const { rerender } = render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel items={wordInsertItems({})} />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  let panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '页码' }));
  let numbers = await screen.findByRole('group', { name: '页码选项' });
  // Without bound tools every page number entry stays a disabled placeholder.
  expect(
    within(numbers)
      .getAllByRole('button')
      .map((item) => (item as HTMLButtonElement).disabled)
  ).toEqual([true, true, true]);

  rerender(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({
          pageNumberTool: <button onClick={insert}>位于页脚</button>,
          pageNumberHeaderTool: <button onClick={insert}>位于页眉</button>
        })}
      />
    </OfficeToolbarPopover>
  );
  panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '页码' }));
  numbers = await screen.findByRole('group', { name: '页码选项' });
  expect(
    within(numbers)
      .getAllByRole('button')
      .map((item) => (item as HTMLButtonElement).disabled)
  ).toEqual([true, false, false]);
  fireEvent.click(within(numbers).getByRole('button', { name: '位于页眉' }));
  fireEvent.click(within(numbers).getByRole('button', { name: '位于页脚' }));
  expect(insert).toHaveBeenCalledTimes(2);
});

it('applies a column count from the Page menu', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^分栏/ }));
  const two = await screen.findByRole('menuitem', { name: '2 栏' });
  fireEvent.click(two);
  expect(session.run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageLayout', pageLayout: { columns: 2 } }]
  });
});
