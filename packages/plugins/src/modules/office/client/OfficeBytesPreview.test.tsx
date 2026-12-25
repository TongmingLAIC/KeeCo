import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeBytesPreview } from './OfficeBytesPreview';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('loads phone slides and sheet windows serially and discards late replies on file change', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {}
  }));
  vi.stubGlobal('IntersectionObserver', undefined);
  const create = vi.fn(() => 'blob:slide');
  const revoke = vi.fn();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = create;
      static override revokeObjectURL = revoke;
    }
  );
  const worker = () => ({ postMessage: vi.fn(), terminate: vi.fn(), onmessage: vi.fn() });
  const deck = worker();
  const book = worker();
  const workers = [deck, book];
  vi.stubGlobal(
    'Worker',
    vi.fn(function () {
      return workers.shift();
    })
  );
  const reply = (source: typeof deck, data: unknown) =>
    act(async () => {
      source.onmessage({ data });
    });
  const onFailure = vi.fn();
  const view = render(
    <OfficeBytesPreview bytes={new Uint8Array(1)} format="pptx" onFailure={onFailure} />
  );
  expect(deck.postMessage.mock.calls[0]![0].overview).toBe(true);
  await reply(deck, { result: { targets: ['1', '2'], width: 1600, height: 900 } });
  expect(view.container.querySelector('[data-mobile-document]')).toBeTruthy();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(deck.postMessage).toHaveBeenLastCalledWith({ page: 0, row: 1, column: 1 });
  await reply(deck, { result: { targets: [], svg: '<svg/>' } });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/svg+xml' }));
  expect(screen.getByRole('img', { name: '幻灯片 1' })).toBeTruthy();
  expect(deck.postMessage).toHaveBeenLastCalledWith({ page: 1, row: 1, column: 1 });

  view.rerender(
    <OfficeBytesPreview bytes={new Uint8Array(1)} format="xlsx" onFailure={onFailure} />
  );
  expect(deck.terminate).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledWith('blob:slide');
  await reply(deck, { error: 'expired' });
  const sheets = ['收入', '成本'].map((name, i) => ({
    name,
    sheetId: String(i),
    rowCount: 3,
    columnCount: 2,
    cells: []
  }));
  await reply(book, { result: { targets: [], sheets } });
  expect(book.postMessage).toHaveBeenCalledTimes(2);
  expect(book.postMessage).toHaveBeenLastCalledWith({ page: 0, sheetId: '0', row: 1, column: 1 });
  const sheet = {
    ...sheets[0],
    cells: [{ cell: 'A1', value: '合计' }],
    window: { rowStart: 1, columnStart: 1, rowCount: 40, columnCount: 10 }
  };
  await reply(book, { result: { targets: [], sheet } });
  expect(screen.getByText('合计')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  expect(book.postMessage).toHaveBeenLastCalledWith({ page: 0, sheetId: '1', row: 1, column: 1 });
  await reply(book, { error: '暂时不可用' });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
  });
  expect(book.postMessage).toHaveBeenCalledTimes(4);
  expect(book.postMessage).toHaveBeenLastCalledWith({ page: 0, sheetId: '1', row: 1, column: 1 });
  view.unmount();
  expect(book.terminate).toHaveBeenCalledOnce();
  expect(onFailure).not.toHaveBeenCalled();
});

it('turns slides by page and blocks overlapping requests while rendering', async () => {
  const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: vi.fn() };
  vi.stubGlobal(
    'Worker',
    vi.fn(function () {
      return worker;
    })
  );
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = vi.fn(() => 'blob:slide');
      static override revokeObjectURL = vi.fn();
    }
  );
  render(<OfficeBytesPreview bytes={new Uint8Array(1)} format="pptx" onFailure={vi.fn()} />);
  const reply = () =>
    act(async () => {
      worker.onmessage({ data: { result: { targets: ['1', '2'], svg: '<svg/>' } } });
    });
  await reply();
  expect(screen.queryByRole('combobox')).toBeNull();
  const next = screen.getByRole<HTMLButtonElement>('button', { name: '下一张幻灯片' });
  fireEvent.click(next);
  expect(next.disabled).toBe(true);
  expect(worker.postMessage).toHaveBeenLastCalledWith({ page: 1, row: 1, column: 1 });
  await reply();
  expect(screen.getByText('2 / 2')).toBeTruthy();
  expect(next.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '上一张幻灯片' }));
  expect(worker.postMessage).toHaveBeenLastCalledWith({ page: 0, row: 1, column: 1 });
});
