import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { createOfficeSlideRenderer, OfficeSlideThumbnails } from './OfficeSlideThumbnails';

vi.mock('@keeco/plugins/documents/client/api/office', () => ({
  invokeOffice: vi.fn(),
  fetchOfficeCapabilities: vi.fn(async () => ({}))
}));
const document: OfficeDocument = { documentId: 'deck', version: 1, digest: 'v1' };
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" />';
beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shares in-flight and completed renders only within the opened document version', async () => {
  vi.mocked(invokeOffice).mockImplementation(async () => ({ ...document, result: { svg } }));
  const renderSlide = createOfficeSlideRenderer(document);
  const first = renderSlide('slide-1');
  expect(renderSlide('slide-1')).toBe(first);
  await expect(first).resolves.toBe(svg);
  await expect(renderSlide('slide-1')).resolves.toBe(svg);
  expect(invokeOffice).toHaveBeenCalledOnce();
  const updated = { ...document, version: 2, digest: 'v2' };
  vi.mocked(invokeOffice).mockResolvedValue({ ...updated, result: { svg } });
  await createOfficeSlideRenderer(updated)('slide-1');
  expect(invokeOffice).toHaveBeenCalledTimes(2);
});

it('evicts failed renders so retry can recover without reopening the document', async () => {
  vi.mocked(invokeOffice)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ ...document, result: { svg } });
  const renderSlide = createOfficeSlideRenderer(document);
  await expect(renderSlide('slide-1')).rejects.toThrow('offline');
  await expect(renderSlide('slide-1')).resolves.toBe(svg);
  expect(invokeOffice).toHaveBeenCalledTimes(2);
});

it('loads the selected thumbnail and only requests other pages when near the visible strip', async () => {
  const visibility = new Map<Element, IntersectionObserverCallback>();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(element: Element) {
        visibility.set(element, this.callback);
      }
      disconnect() {}
    }
  );
  const renderSlide = vi.fn().mockResolvedValue(svg);
  const slides = Array.from({ length: 30 }, (_, index) => ({
    slideId: `slide-${index + 1}`,
    elements: []
  }));
  render(
    <OfficeSlideThumbnails
      slides={slides}
      selected={0}
      activeSvg=""
      renderSlide={renderSlide}
      onSelect={() => {}}
    />
  );
  await waitFor(() => expect(renderSlide).toHaveBeenCalledTimes(1));
  expect(renderSlide).toHaveBeenCalledWith('slide-1');
  expect(
    screen
      .getByRole('button', { name: '第 1 页：幻灯片' })
      .querySelector('img')
      ?.getAttribute('src')
  ).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
  const last = screen.getByRole('button', { name: '第 30 页：幻灯片' });
  await act(async () => {
    visibility.get(last)?.(
      [
        {
          isIntersecting: true,
          target: last,
          boundingClientRect: last.getBoundingClientRect(),
          intersectionRect: last.getBoundingClientRect(),
          rootBounds: null,
          intersectionRatio: 1,
          time: 0
        }
      ],
      {} as IntersectionObserver
    );
  });
  await waitFor(() => expect(renderSlide).toHaveBeenCalledTimes(2));
  expect(renderSlide).toHaveBeenLastCalledWith('slide-30');
});

it('keeps the selected thumbnail visible when the preview pane is resized', async () => {
  let resize!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  const slides = Array.from({ length: 4 }, (_, index) => ({
    slideId: `slide-${index}`,
    elements: []
  }));
  render(
    <OfficeSlideThumbnails
      slides={slides}
      selected={3}
      activeSvg=""
      renderSlide={async () => svg}
      onSelect={() => {}}
    />
  );
  const last = screen.getByRole('button', { name: '第 4 页：幻灯片' });
  const reveal = vi.fn();
  Object.assign(last, { scrollIntoView: reveal });
  await act(async () => {
    resize();
  });
  expect(reveal).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
});

it('offers right-click page actions targeted at the chosen slide', async () => {
  const slides = [1, 2, 3].map((number) => ({
    slideId: `slide-${number}`,
    elements: []
  }));
  const actions = {
    disabled: false,
    onInsertAfter: vi.fn(),
    onMoveUp: vi.fn(),
    onMoveDown: vi.fn(),
    onDelete: vi.fn()
  };
  render(
    <OfficeSlideThumbnails
      slides={slides}
      selected={1}
      activeSvg=""
      renderSlide={async () => svg}
      onSelect={() => {}}
      actions={actions}
    />
  );
  const second = screen.getByRole('button', { name: '第 2 页：幻灯片' });
  fireEvent.contextMenu(second);
  const menu = await screen.findByRole('menu');
  fireEvent.click(within(menu).getByText('在此页后插入新页'));
  expect(actions.onInsertAfter).toHaveBeenCalledWith(1);
  fireEvent.contextMenu(second);
  await screen.findByRole('menu');
  fireEvent.click(within(menu).getByText('上移一页'));
  expect(actions.onMoveUp).toHaveBeenCalledWith(1);
  fireEvent.contextMenu(second);
  await screen.findByRole('menu');
  fireEvent.click(within(menu).getByText('下移一页'));
  expect(actions.onMoveDown).toHaveBeenCalledWith(1);
  fireEvent.contextMenu(second);
  await screen.findByRole('menu');
  fireEvent.click(within(menu).getByText('删除本页'));
  expect(actions.onDelete).toHaveBeenCalledWith(1);
});

it('hides and shows a slide from the page menu and marks hidden pages', async () => {
  const slides = [1, 2].map((number) => ({
    slideId: `slide-${number}`,
    elements: []
  }));
  const onToggleHidden = vi.fn();
  const props = { activeSvg: '', onSelect: vi.fn(), renderSlide: async () => svg };
  const actions = { disabled: false, onToggleHidden };
  const view = render(
    <OfficeSlideThumbnails {...props} slides={slides} selected={0} actions={actions} />
  );
  fireEvent.contextMenu(screen.getByRole('button', { name: '第 1 页：幻灯片' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '隐藏本页' }));
  expect(onToggleHidden).toHaveBeenCalledWith(0, true);

  const hidden = [{ ...slides[0]!, hidden: true }, slides[1]!];
  view.rerender(
    <OfficeSlideThumbnails {...props} slides={hidden} selected={0} actions={actions} />
  );
  const first = screen.getByRole('button', { name: '第 1 页：幻灯片' });
  expect(first.className).toContain('is-hidden-slide');
  expect(within(first).getByText('隐藏')).toBeTruthy();
  fireEvent.contextMenu(first);
  fireEvent.click(await screen.findByRole('menuitem', { name: '显示本页' }));
  expect(onToggleHidden).toHaveBeenLastCalledWith(0, false);
});

it('keeps an open page menu on its slide when the deck order changes', async () => {
  const slides = [1, 2, 3].map((number) => ({
    slideId: `slide-${number}`,
    elements: []
  }));
  const onDelete = vi.fn();
  const props = { activeSvg: '', onSelect: vi.fn(), renderSlide: async () => svg };
  const actions = { disabled: false, onDelete };
  const view = render(
    <OfficeSlideThumbnails {...props} slides={slides} selected={1} actions={actions} />
  );
  fireEvent.contextMenu(screen.getByRole('button', { name: '第 2 页：幻灯片' }));
  expect(await screen.findByRole('menuitem', { name: '删除本页' })).toBeTruthy();

  const reordered = [slides[2]!, slides[0]!, slides[1]!];
  view.rerender(
    <OfficeSlideThumbnails {...props} slides={reordered} selected={2} actions={actions} />
  );
  const deleteItem = (await screen.findAllByRole('menuitem', { name: '删除本页' })).find(
    (item) => item.closest<HTMLElement>('.office-float-dropdown')?.style.pointerEvents !== 'none'
  );
  expect(deleteItem).toBeDefined();
  fireEvent.click(deleteItem!);
  expect(onDelete).toHaveBeenCalledExactlyOnceWith(2);
});

it('references the selected slide range in page order while retaining stable slide ids', async () => {
  const slides = [1, 2, 3, 4].map((number) => ({
    slideId: `slide-${number}`,
    elements: []
  }));
  const onReference = vi.fn();
  const view = render(
    <OfficeSlideThumbnails
      slides={slides}
      selected={0}
      activeSvg=""
      renderSlide={async () => svg}
      onSelect={() => {}}
      actions={{ disabled: false, onReference }}
    />
  );
  const first = screen.getByRole('button', { name: '第 1 页：幻灯片' });
  const second = screen.getByRole('button', { name: '第 2 页：幻灯片' });
  const third = screen.getByRole('button', { name: '第 3 页：幻灯片' });
  fireEvent.click(first);
  fireEvent.click(third, { shiftKey: true });
  expect(first.getAttribute('aria-pressed')).toBe('true');
  expect(second.getAttribute('aria-pressed')).toBe('true');
  expect(third.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(second, { ctrlKey: true });
  expect(second.getAttribute('aria-pressed')).toBe('false');
  expect(view.container.querySelector('.office-slide-navigation')).toBeNull();
  fireEvent.contextMenu(first);
  const selectedMenu = await screen.findByRole('menu');
  fireEvent.click(within(selectedMenu).getByText('引用选中的 2 页'));
  expect(onReference).toHaveBeenCalledWith([0, 2]);

  fireEvent.contextMenu(screen.getByRole('button', { name: '第 4 页：幻灯片' }));
  const menu = await screen.findByRole('menuitem', { name: '引用本页到对话' });
  fireEvent.click(menu);
  expect(onReference).toHaveBeenLastCalledWith([3]);

  view.rerender(
    <OfficeSlideThumbnails
      slides={slides}
      selected={3}
      activeSvg=""
      renderSlide={async () => svg}
      onSelect={() => {}}
      actions={{ disabled: false, onReference }}
    />
  );
  expect(screen.getByRole('button', { name: '第 4 页：幻灯片' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  fireEvent.contextMenu(screen.getByRole('button', { name: '第 4 页：幻灯片' }));
  const currentMenu = await waitFor(() => {
    const menu = view.baseElement.querySelector(
      '.ant-dropdown:not(.ant-slide-up-leave):not(.ant-dropdown-hidden)'
    );
    expect(menu).toBeTruthy();
    return menu as HTMLElement;
  });
  fireEvent.click(within(currentMenu).getByText('引用本页到对话'));
  expect(onReference).toHaveBeenLastCalledWith([3]);
});

it('hides the right-click page menu while the document is locked or dirty', () => {
  const slides = [1, 2].map((number) => ({
    slideId: `slide-${number}`,
    elements: []
  }));
  render(
    <OfficeSlideThumbnails
      slides={slides}
      selected={0}
      activeSvg=""
      renderSlide={async () => svg}
      onSelect={() => {}}
      actions={{ disabled: true, onInsertAfter: vi.fn() }}
    />
  );
  fireEvent.contextMenu(screen.getByRole('button', { name: '第 1 页：幻灯片' }));
  expect(screen.queryByRole('menu')).toBeNull();
});
