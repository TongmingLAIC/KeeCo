import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfficePptPrintPreview } from './OfficePptPrintPreview';

const slides = [
  { slideId: 'slide-1', elements: [] },
  { slideId: 'slide-2', elements: [] }
];
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';

beforeEach(() => {
  vi.spyOn(window, 'print').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders one page per slide and prints from the toolbar', async () => {
  const renderSlide = vi.fn().mockResolvedValue(svg);
  const onClose = vi.fn();
  render(<OfficePptPrintPreview slides={slides} renderSlide={renderSlide} onClose={onClose} />);
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText('共 2 页')).toBeTruthy();
  await waitFor(() => expect(dialog.querySelectorAll('img').length).toBe(2));
  expect(renderSlide).toHaveBeenCalledTimes(2);
  fireEvent.click(within(dialog).getByRole('button', { name: '打印' }));
  expect(window.print).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭预览' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it.each(['ctrlKey', 'metaKey'] as const)(
  'closes on Escape and prints with %s+P without editing the file',
  (modifier) => {
    const renderSlide = vi.fn().mockResolvedValue(svg);
    const onClose = vi.fn();
    render(<OfficePptPrintPreview slides={slides} renderSlide={renderSlide} onClose={onClose} />);
    fireEvent.keyDown(document, { key: 'p', [modifier]: true });
    expect(window.print).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  }
);

it('skips slides hidden during a show, like PowerPoint print', async () => {
  const renderSlide = vi.fn().mockResolvedValue(svg);
  const hidden = [
    { slideId: 'slide-1', elements: [] },
    { slideId: 'slide-2', elements: [], hidden: true },
    { slideId: 'slide-3', elements: [] }
  ];
  render(<OfficePptPrintPreview slides={hidden} renderSlide={renderSlide} onClose={vi.fn()} />);
  const dialog = screen.getByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText('共 2 页')).toBeTruthy();
  await waitFor(() => expect(dialog.querySelectorAll('img').length).toBe(2));
  expect(renderSlide).toHaveBeenCalledTimes(2);
  expect(renderSlide).not.toHaveBeenCalledWith('slide-2');
});

it('reports a slide that fails to render and can retry', async () => {
  const renderSlide = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(svg);
  render(
    <OfficePptPrintPreview slides={[slides[0]!]} renderSlide={renderSlide} onClose={vi.fn()} />
  );
  expect(await screen.findByText('第 1 页暂时无法加载。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重新渲染' }));
  await waitFor(() => expect(document.querySelectorAll('img').length).toBe(1));
});
