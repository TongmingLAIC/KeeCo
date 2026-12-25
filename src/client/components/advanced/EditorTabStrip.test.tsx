import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EditorTab, EditorTabList } from './EditorTabStrip';

afterEach(cleanup);

it('renames a resource in its tab title and cancels editing with Escape', async () => {
  const onRename = vi.fn(async () => {});
  render(<EditorTab title="终端 · zsh" selected tabProps={{}} onRename={onRename} />);
  fireEvent.doubleClick(screen.getByRole('tab', { name: '终端 · zsh' }));
  const input = screen.getByRole('textbox', { name: '重命名标签页' });
  fireEvent.change(input, { target: { value: '编译' } });
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
  expect(onRename).toHaveBeenCalledExactlyOnceWith('编译');
  fireEvent.doubleClick(screen.getByRole('tab', { name: '终端 · zsh' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '取消的名称' } });
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(onRename).toHaveBeenCalledTimes(1);
});

it('keeps a failed rename editable and ignores IME confirmation keys', async () => {
  const onRename = vi.fn(async () => {
    throw new Error('连接中断');
  });
  render(<EditorTab title="终端" selected tabProps={{}} onRename={onRename} />);
  fireEvent.doubleClick(screen.getByRole('tab'));
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '编译' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(onRename).not.toHaveBeenCalled();
  await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(input.getAttribute('title')).toBe('连接中断');
});

function scrollableList() {
  render(<EditorTabList aria-label="文档标签" />);
  const list = screen.getByRole('tablist');
  Object.defineProperty(list, 'clientWidth', { configurable: true, value: 300 });
  Object.defineProperty(list, 'scrollWidth', { configurable: true, value: 900 });
  return list;
}

it('marks only the edges with more tabs to scroll to', async () => {
  const list = scrollableList();
  await act(async () => {
    list.appendChild(document.createElement('div'));
  });
  expect(list.hasAttribute('data-more-start')).toBe(false);
  expect(list.hasAttribute('data-more-end')).toBe(true);
  await act(async () => {
    list.scrollLeft = 600;
    list.dispatchEvent(new Event('scroll'));
  });
  expect(list.hasAttribute('data-more-start')).toBe(true);
  expect(list.hasAttribute('data-more-end')).toBe(false);
});

it('scrolls overflowing tabs with a mouse wheel and contains scrolling at both ends', () => {
  const list = scrollableList();
  for (const [deltaY, expected] of [
    [80, 80],
    [800, 600],
    [80, 600],
    [-900, 0]
  ]) {
    const event = createEvent.wheel(list, { deltaY, cancelable: true });
    fireEvent(list, event);
    expect(list.scrollLeft).toBe(expected);
    expect(event.defaultPrevented).toBe(true);
  }
});

it('supports line and page wheel units without interfering with zoom or native horizontal gestures', () => {
  const list = scrollableList();
  list.style.lineHeight = '20px';
  fireEvent.wheel(list, { deltaY: 3, deltaMode: 1 });
  expect(list.scrollLeft).toBe(60);
  fireEvent.wheel(list, { deltaY: 1, deltaMode: 2 });
  expect(list.scrollLeft).toBe(360);
  for (const init of [{ ctrlKey: true }, { metaKey: true }, { deltaX: 60 }]) {
    const event = createEvent.wheel(list, { deltaY: 40, cancelable: true, ...init });
    fireEvent(list, event);
    expect(event.defaultPrevented).toBe(false);
    expect(list.scrollLeft).toBe(360);
  }
  Object.defineProperty(list, 'scrollWidth', { value: 300 });
  const event = createEvent.wheel(list, { deltaY: 40, cancelable: true });
  fireEvent(list, event);
  expect(event.defaultPrevented).toBe(false);
});

it('requests a middle-click close without selecting the tab or enabling mouse autoscroll', () => {
  const onClose = vi.fn();
  const onSelect = vi.fn();
  render(
    <EditorTab
      title="计划.docx"
      selected={false}
      dirty
      onClose={onClose}
      tabProps={{ onClick: onSelect }}
    />
  );
  const tab = screen.getByRole('tab');
  const down = createEvent.mouseDown(tab, { button: 1, cancelable: true });
  fireEvent(tab, down);
  expect(down.defaultPrevented).toBe(true);
  fireEvent(tab, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent(tab, new MouseEvent('auxclick', { button: 2, bubbles: true }));
  expect(onClose).toHaveBeenCalledTimes(1);
});
