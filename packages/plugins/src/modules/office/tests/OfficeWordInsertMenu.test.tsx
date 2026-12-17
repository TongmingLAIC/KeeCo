// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import {
  OfficeWordInsertPanel,
  wordBreakItems,
  wordInsertItems,
  wordMenuDisabledReason
} from '../client/OfficeWordInsertMenu';
import { OfficeToolbarPopover } from '../client/OfficeToolbarPopover';
import { OfficeWordTools } from '../client/OfficeWordTools';
import { OfficeViewActive } from '../client/officeViewState';
import type { OfficeSession } from '../client/useOfficeSession';

vi.mock('@keeco/shared/interfaceCopy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/interfaceCopy')>();
  return {
    ...actual,
    interfaceCopy: (message: string, values: Record<string, string> = {}) =>
      message.replace(/{{(\w+)}}/g, (_, key: string) => values[key] ?? `{{${key}}}`)
  };
});

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
);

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
    '文档目录',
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

it('states the caret reason on a disabled break instead of calling it unbuilt', () => {
  const reason = '请将光标放在可编辑的正文段落中';
  // A plain-string label is what the disabled title can name; a wired tool node
  // keeps its own control and title.
  const items = wordBreakItems({
    pageBreakTool: '分页符',
    columnBreakTool: '分栏符',
    breakUnavailableReason: reason
  });
  const column = items.find((item) => item.key === 'column-break')!;
  expect(column).toMatchObject({ disabled: false, disabledReason: reason });
  expect(wordMenuDisabledReason({ ...column, disabled: true })).toBe(`分栏符 · ${reason}`);
  // Without a bound tool the entry really is unbuilt, and says so.
  const unwired = wordBreakItems({});
  expect(wordMenuDisabledReason(unwired.find((item) => item.key === 'column-break')!)).toBe(
    '分栏符 · 此功能暂未接入'
  );
  expect(wordMenuDisabledReason({ key: 'x', label: '分栏符', disabled: false })).toBeUndefined();
  expect(wordMenuDisabledReason({ key: 'x', label: <span>分栏符</span>, disabled: true })).toBe(
    '此功能暂未接入'
  );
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
    '文档目录',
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
    '页面颜色',
    '分栏',
    '镜像页边距',
    '首页不同',
    '行网格',
    '栏间距',
    '装订线',
    '行号',
    '页面边框',
    '垂直对齐',
    '页码',
    '页码格式',
    '页眉页脚',
    '距边界'
  ]);
  fireEvent.click(outline);
  expect(screen.getByRole('navigation', { name: '文档大纲' })).toBeTruthy();
});

it('dispatches the line grid choice through setPageLayout', async () => {
  const run = vi.fn().mockResolvedValue(true);
  render(
    <OfficeWordTools
      session={{ ...session, run } as unknown as OfficeSession}
      onFocusBlock={() => {}}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /行网格/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '24 磅' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageLayout', pageLayout: { lineGridPt: 24 } }]
  });
});

it('dispatches the header distance choice through setPageLayout', async () => {
  const run = vi.fn().mockResolvedValue(true);
  render(
    <OfficeWordTools
      session={{ ...session, run } as unknown as OfficeSession}
      onFocusBlock={() => {}}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /距边界/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '页眉距边界 36 磅' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageLayout', pageLayout: { headerDistancePt: 36 } }]
  });
});

it('dispatches the column spacing choice through setPageLayout', async () => {
  const run = vi.fn().mockResolvedValue(true);
  render(
    <OfficeWordTools
      session={{ ...session, run } as unknown as OfficeSession}
      onFocusBlock={() => {}}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /栏间距/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '36 磅' }));
  expect(run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageLayout', pageLayout: { columnSpacePt: 36 } }]
  });
});

it('enables the caption entry only when a handler is wired and dispatches on click', async () => {
  const insert = vi.fn();
  const { unmount } = render(
    <OfficeWordTools session={session} onFocusBlock={() => {}} onInsertCaption={insert} />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  const enabled = await screen.findByRole('menuitem', { name: '题注' });
  expect(enabled.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(enabled);
  expect(insert).toHaveBeenCalledTimes(1);
  unmount();

  // Without a handler the entry stays a disabled placeholder.
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^插入/ }));
  const disabled = await screen.findByRole('menuitem', { name: '题注' });
  expect(disabled.getAttribute('aria-disabled')).toBe('true');
});

it('enables the ribbon Reference divider entry only when a handler is wired and dispatches on click', async () => {
  const insert = vi.fn();
  const { unmount } = render(
    <OfficeWordTools session={session} onFocusBlock={() => {}} expanded onInsertDivider={insert} />
  );
  fireEvent.click(screen.getByRole('tab', { name: '引用' }));
  const enabled = screen.getByRole('button', { name: '分隔线' }) as HTMLButtonElement;
  expect(enabled.disabled).toBe(false);
  fireEvent.click(enabled);
  expect(insert).toHaveBeenCalledTimes(1);
  unmount();

  render(<OfficeWordTools session={session} onFocusBlock={() => {}} expanded />);
  fireEvent.click(screen.getByRole('tab', { name: '引用' }));
  expect((screen.getByRole('button', { name: '分隔线' }) as HTMLButtonElement).disabled).toBe(true);
});

it('toggles the ruler from the compact Page menu when a handler is wired', async () => {
  const toggle = vi.fn();
  render(
    <OfficeWordTools session={session} onFocusBlock={() => {}} ruler onToggleRuler={toggle} />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '✓ 显示标尺' }));
  expect(toggle).toHaveBeenCalledTimes(1);
});

it('enables compact Reference note entries only when their handlers are wired', async () => {
  const footnote = vi.fn();
  const endnote = vi.fn();
  const { unmount } = render(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      onInsertFootnote={footnote}
      onInsertEndnote={endnote}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^引用/ }));
  const enabledFootnote = await screen.findByRole('menuitem', { name: '插入脚注' });
  expect(enabledFootnote.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(enabledFootnote);
  expect(footnote).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^引用/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '插入尾注' }));
  expect(endnote).toHaveBeenCalledTimes(1);
  unmount();

  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^引用/ }));
  const disabled = await screen.findByRole('menuitem', { name: '插入脚注' });
  expect(disabled.getAttribute('aria-disabled')).toBe('true');
});

it('enables the ribbon View presentation entry only when a handler is wired and dispatches on click', async () => {
  const present = vi.fn();
  const { unmount } = render(
    <OfficeWordTools session={session} onFocusBlock={() => {}} expanded onPresent={present} />
  );
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  const enabled = screen.getByRole('button', { name: '开始演示' }) as HTMLButtonElement;
  expect(enabled.disabled).toBe(false);
  fireEvent.click(enabled);
  expect(present).toHaveBeenCalledTimes(1);
  unmount();

  render(<OfficeWordTools session={session} onFocusBlock={() => {}} expanded />);
  fireEvent.click(screen.getByRole('tab', { name: '视图' }));
  expect((screen.getByRole('button', { name: '开始演示' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});

it('toggles the outline panel from the ribbon Page menu', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} expanded />);
  fireEvent.click(screen.getByRole('tab', { name: '页面' }));
  fireEvent.click(screen.getByRole('button', { name: '大纲' }));
  expect(screen.getByRole('navigation', { name: '文档大纲' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '✓ 大纲' }));
  expect(screen.queryByRole('navigation', { name: '文档大纲' })).toBeNull();
});

it('toggles comment marks from the compact Page menu when a handler is wired', async () => {
  const toggle = vi.fn();
  render(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      comments={false}
      onToggleComments={toggle}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示批注' }));
  expect(toggle).toHaveBeenCalledTimes(1);
});

it('lists every bookmark and jumps to its paragraph from the Page menu', async () => {
  const focus = vi.fn();
  const bookmarked = {
    ...session,
    document: {
      documentId: 'word',
      result: {
        inspect: {
          blocks: [
            {
              blockId: 'p1',
              type: 'paragraph',
              text: '第一章',
              editable: true,
              bookmarks: [{ name: 'Intro', start: 0, end: 3 }]
            },
            {
              blockId: 'p2',
              type: 'paragraph',
              text: '正文',
              editable: true,
              bookmarks: [{ name: 'Body', start: 0, end: 2 }]
            }
          ]
        }
      }
    }
  } as unknown as OfficeSession;
  render(<OfficeWordTools session={bookmarked} onFocusBlock={focus} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  const entry = (await screen.findByRole('menuitem', { name: '查看全部书签' })) as HTMLElement;
  expect(entry.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(entry);
  const panel = await screen.findByRole('navigation', { name: '文档书签' });
  expect(
    within(panel)
      .getAllByRole('button')
      .map((item) => item.textContent)
  ).toEqual(['Intro', 'Body']);
  fireEvent.click(within(panel).getByRole('button', { name: 'Body' }));
  expect(focus).toHaveBeenCalledWith('p2');
});

it('keeps the bookmark list disabled when the document has none', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  const entry = (await screen.findByRole('menuitem', { name: '查看全部书签' })) as HTMLElement;
  expect(entry.getAttribute('aria-disabled')).toBe('true');
});

it('sets document zoom from the View menu and offers fit width', async () => {
  const zoom = vi.fn();
  const fit = vi.fn();
  render(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      zoom={100}
      onZoom={zoom}
      fitWidth={false}
      onFitWidth={fit}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^显示比例/ }));
  const submenu = (await screen.findByRole('menuitem', { name: /125%/ })).closest(
    '[role="menu"]'
  ) as HTMLElement;
  expect(
    within(submenu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
  ).toEqual(['适应宽度', '60%', '75%', '90%', '✓ 100%', '110%', '125%', '150%']);
  fireEvent.click(within(submenu).getByRole('menuitem', { name: '125%' }));
  expect(zoom).toHaveBeenCalledWith(125);
  fireEvent.click(within(submenu).getByRole('menuitem', { name: '适应宽度' }));
  expect(fit).toHaveBeenCalledTimes(1);
});

it('resets the document to 100% from the View menu', async () => {
  const zoom = vi.fn();
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} zoom={150} onZoom={zoom} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示100%' }));
  expect(zoom).toHaveBeenCalledWith(100);
});

it('keeps zoom entries disabled when no zoom control is bound', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  expect(
    (await screen.findByRole('menuitem', { name: /^显示比例/ })).getAttribute('aria-disabled')
  ).toBe('true');
  expect(
    (await screen.findByRole('menuitem', { name: '显示100%' })).getAttribute('aria-disabled')
  ).toBe('true');
});

it('opens header and footer text from the compact Page menu', async () => {
  const header = vi.fn();
  const footer = vi.fn();
  render(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      headerTool={<button onClick={header}>插入页眉</button>}
      footerTool={<button onClick={footer}>插入页脚</button>}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页眉页脚/ }));
  const submenu = (await screen.findByRole('button', { name: '插入页脚' })).closest(
    '[role="menu"]'
  ) as HTMLElement;
  expect(
    within(submenu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
  ).toEqual(['插入页眉', '插入页脚']);
  fireEvent.click(within(submenu).getByRole('button', { name: '插入页眉' }));
  expect(header).toHaveBeenCalledTimes(1);
});

it('enables footnote and endnote entries only when their tools are supplied', async () => {
  const insert = vi.fn();
  const { rerender } = render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel items={wordInsertItems({})} />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  let panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '尾注脚注' }));
  let notes = await screen.findByRole('group', { name: '尾注脚注选项' });
  expect(
    within(notes)
      .getAllByRole('button')
      .map((item) => (item as HTMLButtonElement).disabled)
  ).toEqual([true, true, true]);

  rerender(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({
          footnoteTool: <button onClick={insert}>插入脚注</button>,
          endnoteTool: <button onClick={insert}>插入尾注</button>,
          locateNoteTool: <button onClick={insert}>定位到脚注尾注</button>
        })}
      />
    </OfficeToolbarPopover>
  );
  panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '尾注脚注' }));
  notes = await screen.findByRole('group', { name: '尾注脚注选项' });
  expect(
    within(notes)
      .getAllByRole('button')
      .map((item) => (item as HTMLButtonElement).disabled)
  ).toEqual([false, false, false]);
  fireEvent.click(within(notes).getByRole('button', { name: '插入脚注' }));
  fireEvent.click(within(notes).getByRole('button', { name: '插入尾注' }));
  fireEvent.click(within(notes).getByRole('button', { name: '定位到脚注尾注' }));
  expect(insert).toHaveBeenCalledTimes(3);
});

it('navigates between note references from the ribbon Reference menu', async () => {
  const navigate = vi.fn();
  const { rerender } = render(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      expanded
      onNavigateNote={navigate}
      noteNavigation={{ footnote: true, endnote: false }}
    />
  );
  fireEvent.click(screen.getByRole('tab', { name: '引用' }));
  const previous = screen.getByRole('button', { name: '上一条脚注' });
  expect((previous as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(previous);
  expect(navigate).toHaveBeenCalledWith('footnote', 'previous');
  fireEvent.click(screen.getByRole('button', { name: '下一条脚注' }));
  expect(navigate).toHaveBeenCalledWith('footnote', 'next');
  expect((screen.getByRole('button', { name: '上一条尾注' }) as HTMLButtonElement).disabled).toBe(
    true
  );

  rerender(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      expanded
      onNavigateNote={navigate}
      noteNavigation={{ footnote: false, endnote: false }}
    />
  );
  expect((screen.getByRole('button', { name: '上一条脚注' }) as HTMLButtonElement).disabled).toBe(
    true
  );
});

it('enables the compact locate-note entry only when navigation is wired', async () => {
  const navigate = vi.fn();
  const { unmount } = render(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      onNavigateNote={navigate}
      noteNavigation={{ footnote: true, endnote: false }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^引用/ }));
  const locate = await screen.findByRole('menuitem', { name: '定位到脚注尾注' });
  expect(locate.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(locate);
  expect(navigate).toHaveBeenCalledWith('footnote', 'first');
  unmount();

  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^引用/ }));
  const disabled = await screen.findByRole('menuitem', { name: '定位到脚注尾注' });
  expect(disabled.getAttribute('aria-disabled')).toBe('true');
});

it('enables the shape entry only when a shape tool is supplied', async () => {
  const insert = vi.fn();
  const { rerender } = render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel items={wordInsertItems({})} />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  let panel = await screen.findByRole('group', { name: '插入文档内容' });
  expect((within(panel).getByRole('button', { name: '形状' }) as HTMLButtonElement).disabled).toBe(
    true
  );

  rerender(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({ shapeTool: <button onClick={insert}>形状</button> })}
      />
    </OfficeToolbarPopover>
  );
  panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '形状' }));
  expect(insert).toHaveBeenCalledTimes(1);
});

it('enables the text box entry only when a text box tool is supplied', async () => {
  const insert = vi.fn();
  const { rerender } = render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel items={wordInsertItems({})} />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  let panel = await screen.findByRole('group', { name: '插入文档内容' });
  expect(
    (within(panel).getByRole('button', { name: '文本框' }) as HTMLButtonElement).disabled
  ).toBe(true);

  rerender(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({ textBoxTool: <button onClick={insert}>文本框</button> })}
      />
    </OfficeToolbarPopover>
  );
  panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '文本框' }));
  expect(insert).toHaveBeenCalledTimes(1);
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

it('switches the page reading layout from the View menu', async () => {
  const change = vi.fn();
  const { rerender } = render(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      viewLayout="pages"
      onViewLayout={change}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  const menu = (await screen.findByRole('menuitem', { name: '✓ 分页视图' })).closest(
    '[role="menu"]'
  ) as HTMLElement;
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent)
      .filter((text) => text && /视图|版式/.test(text))
  ).toEqual(['Web版式', '连页视图', '✓ 分页视图']);
  fireEvent.click(within(menu).getByRole('menuitem', { name: '连页视图' }));
  expect(change).toHaveBeenCalledWith('continuous');

  rerender(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      viewLayout="continuous"
      onViewLayout={change}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  expect(await screen.findByRole('menuitem', { name: '✓ 连页视图' })).toBeDefined();
});

it('keeps layout entries disabled when no handler is bound', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  for (const label of ['Web版式', '连页视图', '分页视图'])
    expect(
      (await screen.findByRole('menuitem', { name: label })).getAttribute('aria-disabled')
    ).toBe('true');
});

it('toggles document fullscreen from the View menu and reflects the current state', async () => {
  const toggle = vi.fn();
  const { rerender } = render(
    <OfficeWordTools session={session} onFocusBlock={() => {}} onToggleFullscreen={toggle} />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  const entry = (await screen.findByRole('menuitem', { name: '全屏模式' })) as HTMLElement;
  expect(entry.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(entry);
  expect(toggle).toHaveBeenCalledTimes(1);

  rerender(
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      fullscreen
      onToggleFullscreen={toggle}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  expect(await screen.findByRole('menuitem', { name: '退出全屏' })).toBeDefined();
});

it('keeps the fullscreen entry disabled when no toggle is bound', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^视图/ }));
  expect(
    (await screen.findByRole('menuitem', { name: '全屏模式' })).getAttribute('aria-disabled')
  ).toBe('true');
});

it('enables the header and footer entries only when their tools are supplied', async () => {
  const insert = vi.fn();
  const { rerender } = render(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel items={wordInsertItems({})} />
    </OfficeToolbarPopover>
  );
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  let panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '页眉页脚' }));
  let stories = await screen.findByRole('group', { name: '页眉页脚选项' });
  expect(
    within(stories)
      .getAllByRole('button')
      .map((item) => (item as HTMLButtonElement).disabled)
  ).toEqual([true, true]);

  rerender(
    <OfficeToolbarPopover trigger={(open) => <button aria-expanded={open}>插入</button>}>
      <OfficeWordInsertPanel
        items={wordInsertItems({
          headerTool: <button onClick={insert}>插入页眉</button>,
          footerTool: <button onClick={insert}>插入页脚</button>
        })}
      />
    </OfficeToolbarPopover>
  );
  panel = await screen.findByRole('group', { name: '插入文档内容' });
  fireEvent.click(within(panel).getByRole('button', { name: '页眉页脚' }));
  stories = await screen.findByRole('group', { name: '页眉页脚选项' });
  fireEvent.click(within(stories).getByRole('button', { name: '插入页眉' }));
  fireEvent.click(within(stories).getByRole('button', { name: '插入页脚' }));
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

it('toggles mirror margins from the Page menu', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /镜像页边距/ }));
  expect(session.run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageLayout', pageLayout: { mirrorMargins: true } }]
  });
});

it('toggles a different first-page header from the Page menu', async () => {
  render(<OfficeWordTools session={session} onFocusBlock={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '菜单' }));
  fireEvent.mouseEnter(await screen.findByRole('menuitem', { name: /^页面/ }));
  const item = await screen.findByRole('menuitem', { name: /首页不同/ });
  fireEvent.click(item);
  expect(session.run).toHaveBeenCalledWith('transact', {
    commands: [{ type: 'setPageLayout', pageLayout: { differentFirstPage: true } }]
  });
});

it('exposes the bound page-number, bookmark and toc tools on the ribbon tabs', async () => {
  const footer = vi.fn();
  const bookmark = vi.fn();
  const toc = vi.fn();
  render(
    <OfficeViewActive.Provider value={true}>
      <OfficeWordTools
        session={session}
        onFocusBlock={() => {}}
        expanded
        pageNumberTool={<button onClick={footer}>设置页脚</button>}
        bookmarkTool={<button onClick={bookmark}>书签</button>}
        tocTool={<button onClick={toc}>文档目录</button>}
      />
    </OfficeViewActive.Provider>
  );
  // Page tab: page number becomes a dropdown whose entries are the bound tools.
  fireEvent.click(screen.getByRole('tab', { name: '页面' }));
  const pageNumber = await screen.findByRole('button', { name: /^页码$/ });
  expect((pageNumber as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(pageNumber);
  const footerEntry = await screen.findByRole('menuitem', { name: '设置页脚' });
  fireEvent.click(within(footerEntry).getByRole('button', { name: '设置页脚' }));
  expect(footer).toHaveBeenCalledTimes(1);
  // Bookmark is the bound tool node, not a disabled placeholder.
  const bookmarkEntry = screen.getByRole('button', { name: '书签' });
  expect((bookmarkEntry as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(bookmarkEntry);
  expect(bookmark).toHaveBeenCalledTimes(1);
  // Reference tab: the table of contents tool is bound.
  fireEvent.click(screen.getByRole('tab', { name: '引用' }));
  const tocEntry = await screen.findByRole('button', { name: '文档目录' });
  expect((tocEntry as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(tocEntry);
  expect(toc).toHaveBeenCalledTimes(1);
});

it('enables the table-of-contents settings only when a tool is supplied', async () => {
  const onClick = vi.fn();
  const renderMenu = (tocSettingsTool?: ReactNode) => (
    <OfficeWordTools
      session={session}
      onFocusBlock={() => {}}
      expanded
      tocSettingsTool={tocSettingsTool}
    />
  );
  const openReference = async () => {
    fireEvent.click(await screen.findByRole('tab', { name: '引用' }));
    return screen.findByRole('button', { name: /^设置目录/ });
  };
  const view = render(renderMenu());
  const disabled = await openReference();
  expect((disabled as HTMLButtonElement).disabled).toBe(true);
  view.unmount();

  render(renderMenu(<button onClick={onClick}>设置目录</button>));
  await openReference();
  fireEvent.click(screen.getByRole('button', { name: '设置目录' }));
  expect(onClick).toHaveBeenCalledOnce();
});

it('enables the page-number 当前位置 entry only when its tool is bound', async () => {
  const current = vi.fn();
  const renderTools = (withCurrent: boolean) =>
    render(
      <OfficeViewActive.Provider value={true}>
        <OfficeWordTools
          session={session}
          onFocusBlock={() => {}}
          expanded
          pageNumberCurrentTool={
            withCurrent ? <button onClick={current}>当前位置</button> : undefined
          }
        />
      </OfficeViewActive.Provider>
    );
  // Without the tool the entry stays a disabled placeholder.
  const first = renderTools(false);
  fireEvent.click(screen.getByRole('tab', { name: '页面' }));
  fireEvent.click(await screen.findByRole('button', { name: /^页码$/ }));
  const placeholder = await screen.findByRole('menuitem', { name: '当前位置' });
  expect((placeholder as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
  first.unmount();
  // With the tool bound the entry renders the tool node and fires it.
  renderTools(true);
  fireEvent.click(screen.getByRole('tab', { name: '页面' }));
  fireEvent.click(await screen.findByRole('button', { name: /^页码$/ }));
  const entry = await screen.findByRole('menuitem', { name: '当前位置' });
  fireEvent.click(within(entry).getByRole('button', { name: '当前位置' }));
  expect(current).toHaveBeenCalledTimes(1);
});
