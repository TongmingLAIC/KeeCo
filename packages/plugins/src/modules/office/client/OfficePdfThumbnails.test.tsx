import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfficePdfThumbnails } from './OfficePdfThumbnails';

const renderPage = vi.fn();
const pdf = {
  numPages: 3,
  getPage: vi.fn(async (page: number) => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
    render: (args: unknown) => {
      return (
        renderPage({ ...(args as object), page }) ?? { promise: Promise.resolve(), cancel: vi.fn() }
      );
    }
  }))
} as never;

beforeEach(() => {
  renderPage.mockReset();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as CanvasRenderingContext2D
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('opens a thumbnail strip, marks the current page and jumps on click', async () => {
  const onPageChange = vi.fn();
  render(<OfficePdfThumbnails pdf={pdf} count={3} page={1} onPageChange={onPageChange} />);
  fireEvent.click(screen.getByRole('button', { name: '缩略图' }));
  const nav = await screen.findByRole('navigation', { name: 'PDF 页面缩略图' });
  const items = within(nav).getAllByRole('button');
  expect(items).toHaveLength(3);
  expect(items[0]!.getAttribute('aria-current')).toBe('page');
  expect(items[1]!.getAttribute('aria-current')).toBeNull();
  // Thumbnails render lazily but the canvases are present for every page.
  await waitFor(() =>
    expect(within(nav).getAllByRole('img', { name: /页缩略图/ })).toHaveLength(3)
  );
  fireEvent.click(items[2]!);
  expect(onPageChange).toHaveBeenCalledWith(3);
});

it('scrolls the current page into view when the strip opens on a long document', async () => {
  const reveal = vi.fn();
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = reveal;
  try {
    render(<OfficePdfThumbnails pdf={pdf} count={20} page={12} onPageChange={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '缩略图' }));
    await screen.findByRole('navigation', { name: 'PDF 页面缩略图' });
    await waitFor(() => expect(reveal).toHaveBeenCalled());
    const current = within(screen.getByRole('navigation', { name: 'PDF 页面缩略图' }))
      .getAllByRole('button')
      .find((button) => button.getAttribute('aria-current') === 'page');
    expect(reveal.mock.contexts[0]).toBe(current);
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

it('cancels an unfinished canvas render when the thumbnails unmount', async () => {
  const cancel = vi.fn();
  renderPage.mockReturnValue({ promise: new Promise(() => {}), cancel });
  const view = render(<OfficePdfThumbnails pdf={pdf} count={1} page={1} onPageChange={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '缩略图' }));
  await waitFor(() => expect(renderPage).toHaveBeenCalledTimes(1));
  view.unmount();
  expect(cancel).toHaveBeenCalledTimes(1);
});
