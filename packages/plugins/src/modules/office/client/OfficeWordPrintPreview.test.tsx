import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfficeWordPrintPreview } from './OfficeWordPrintPreview';

const blocks = [
  { blockId: 'p1', type: 'paragraph' as const, text: '第一页正文', runs: [{ text: '第一页正文' }] },
  {
    blockId: 'p2',
    type: 'paragraph' as const,
    text: '第二页正文',
    pageBreakBefore: true,
    runs: [{ text: '第二页正文' }]
  }
];

beforeEach(() => {
  vi.spyOn(window, 'print').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders one paper per page split and prints from the toolbar', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview blocks={blocks} noteNumber={{}} noteText={{}} onClose={onClose} />
  );
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  const nav = within(dialog).getByRole('navigation', { name: '打印操作' });
  expect(within(nav).getByText('共 2 页')).toBeTruthy();
  expect(dialog.textContent).toContain('第一页正文');
  expect(dialog.textContent).toContain('第二页正文');
  fireEvent.click(within(nav).getByRole('button', { name: '打印' }));
  expect(window.print).toHaveBeenCalledTimes(1);
  fireEvent.click(within(nav).getByRole('button', { name: '关闭预览' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('paints the whole-document page background on every printed page', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview
      blocks={blocks}
      background="#3366CC"
      noteNumber={{}}
      noteText={{}}
      onClose={onClose}
    />
  );
  const pages = document.querySelectorAll('.office-word-present-paper');
  expect(pages).toHaveLength(2);
  for (const page of pages)
    expect((page as HTMLElement).style.backgroundColor).toBe('rgb(51, 102, 204)');
});

it('closes on Escape and prints on Ctrl+P without editing the file', () => {
  const onClose = vi.fn();
  render(
    <OfficeWordPrintPreview blocks={blocks} noteNumber={{}} noteText={{}} onClose={onClose} />
  );
  fireEvent.keyDown(document, { key: 'p', ctrlKey: true });
  expect(window.print).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
});
