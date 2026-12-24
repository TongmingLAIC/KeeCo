import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PdfContent } from './PdfContent';

const engine = vi.hoisted(() => ({ getPage: vi.fn(), destroy: vi.fn(async () => {}) }));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({
    destroy: engine.destroy,
    promise: Promise.resolve({ numPages: 30, getPage: engine.getPage })
  }),
  TextLayer: class {
    textDivs: HTMLSpanElement[] = [];
    textContentItemsStr = ['正文'];
    constructor(private options: { container: HTMLElement }) {}
    render() {
      const text = document.createElement('span');
      text.textContent = this.textContentItemsStr[0]!;
      this.options.container.append(text);
      this.textDivs.push(text);
    }
    cancel() {}
  }
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('scrolls through a mobile PDF without retaining offscreen canvases or losing selectable text', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {}
  }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as CanvasRenderingContext2D
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private notify: (entries: unknown[]) => void) {}
      observe() {
        this.notify([{ contentRect: { width: 300, height: 100 } }]);
      }
      disconnect() {}
    }
  );
  const slots: Element[] = [];
  let intersect!: (entries: Partial<IntersectionObserverEntry>[]) => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(notify: typeof intersect) {
        intersect = notify;
      }
      observe(node: Element) {
        slots.push(node);
      }
      disconnect() {}
    }
  );
  const release = vi.fn();
  engine.getPage.mockImplementation(async (number: number) => {
    if (number === 30) throw new Error('PDF 页面读取失败');
    return {
      getViewport: ({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
        scale
      }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
      streamTextContent: () => ({}),
      cleanup: release
    };
  });
  const failure = vi.fn();
  const view = render(<PdfContent name="test.pdf" bytes={new Uint8Array(1)} onFailure={failure} />);
  expect(await screen.findByRole('region', { name: 'PDF 第 1 页文字，可选择复制' })).toBeTruthy();
  expect(screen.getByText('正文')).toBeTruthy();
  expect(screen.queryByRole('toolbar')).toBeNull();
  expect(engine.getPage.mock.calls).toEqual([[1]]);
  const page = slots[0]?.querySelector<HTMLElement>('.pdf-content-page');
  expect([page?.style.width, page?.style.height]).toEqual(['300px', '400px']);
  act(() =>
    intersect([
      { target: slots[0], isIntersecting: false },
      { target: slots[28], isIntersecting: true }
    ])
  );
  expect(await screen.findByRole('region', { name: 'PDF 第 29 页文字，可选择复制' })).toBeTruthy();
  expect(slots[0]?.querySelector('canvas')).toBeNull();
  expect(release).toHaveBeenCalledOnce();
  expect(engine.getPage.mock.calls).toEqual([[1], [29]]);
  expect(failure).not.toHaveBeenCalled();
  act(() => intersect([{ target: slots[29], isIntersecting: true }]));
  await waitFor(() => expect(failure).toHaveBeenCalledWith('PDF 页面读取失败'));
  view.unmount();
  expect(engine.destroy).toHaveBeenCalledOnce();
});
