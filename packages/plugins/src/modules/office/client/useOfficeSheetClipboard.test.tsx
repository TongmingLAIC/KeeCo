import { act, renderHook, waitFor, cleanup } from '@testing-library/react';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { useOfficeSheetClipboard } from './useOfficeSheetClipboard';
vi.mock('@keeco/plugins/documents/client/api/office', () => ({ invokeOffice: vi.fn() }));
let view: OfficeDocument;
let finish: (value: OfficeDocument) => void;
let write: ReturnType<typeof vi.fn>;
class Item {
  constructor(public data: Record<string, Promise<Blob>>) {}
}
beforeEach(() => {
  vi.clearAllMocks();
  view = {
    documentId: 'book',
    version: 3,
    digest: 'baseline',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        partial: true,
        sheets: [
          {
            sheetId: 's1',
            name: '数据',
            rowCount: 2,
            columnCount: 2,
            truncated: true,
            cells: [{ cell: 'A1', value: 'old' }],
            window: { rowStart: 1, columnStart: 1, rowCount: 1, columnCount: 1 }
          }
        ]
      }
    }
  };
  vi.mocked(invokeOffice).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  write = vi.fn(async (items: Item[]) => {
    await items[0].data['text/plain'];
  });
  vi.stubGlobal('ClipboardItem', Item);
  vi.stubGlobal('Blob', NodeBlob);
  vi.stubGlobal('navigator', { clipboard: { write } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function response() {
  return {
    ...view,
    result: {
      inspect: {
        ...view.result!.inspect,
        sheets: [
          {
            ...view.result!.inspect!.sheets![0],
            cells: [
              { cell: 'A1', value: 'old' },
              { cell: 'B2', value: 'last' }
            ],
            window: { rowStart: 1, columnStart: 1, rowCount: 2, columnCount: 2 }
          }
        ]
      }
    }
  };
}
function event() {
  return { preventDefault: vi.fn(), clipboardData: { setData: vi.fn() } };
}
it('starts a promise-backed clipboard write during the copy gesture and writes only the complete snapshot', async () => {
  const hook = renderHook(() =>
    useOfficeSheetClipboard(view, 's1', { 'cell:s1:B2': 'draft' }, true)
  );
  const copyEvent = event();
  act(() => hook.result.current.copy(copyEvent, 'A1:B2'));
  expect(copyEvent.preventDefault).toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(1);
  expect(copyEvent.clipboardData.setData).not.toHaveBeenCalled();
  expect(hook.result.current.state.kind).toBe('loading');
  await act(async () => {
    finish(response());
  });
  await waitFor(() => expect(hook.result.current.state.kind).toBe('copied'));
  const blob = await write.mock.calls[0][0][0].data['text/plain'];
  expect(await blob.text()).toBe('old\t\n\tdraft\n');
});
it('keeps denied writes ready for a second native copy without another fetch', async () => {
  write.mockRejectedValue(new Error('denied'));
  const hook = renderHook(() => useOfficeSheetClipboard(view, 's1', {}, true));
  act(() => hook.result.current.copy(event(), 'A1:B2'));
  await act(async () => {
    finish(response());
  });
  await waitFor(() => expect(hook.result.current.state.kind).toBe('ready'));
  const retry = event();
  act(() => hook.result.current.copy(retry, 'A1:B2'));
  expect(retry.clipboardData.setData).toHaveBeenCalledWith('text/plain', 'old\t\n\tlast\n');
  expect(invokeOffice).toHaveBeenCalledTimes(1);
});
it('rejects the pending clipboard payload when the document is hidden', async () => {
  const hook = renderHook(({ active }) => useOfficeSheetClipboard(view, 's1', {}, active), {
    initialProps: { active: true }
  });
  act(() => hook.result.current.copy(event(), 'A1:B2'));
  const payload = write.mock.calls[0][0][0].data['text/plain'];
  hook.rerender({ active: false });
  await act(async () => {
    finish(response());
  });
  await expect(payload).rejects.toThrow();
  expect(hook.result.current.state.kind).toBe('idle');
});
it('does not reuse an old prepared copy after local edits change', async () => {
  write.mockRejectedValue(new Error('denied'));
  const hook = renderHook(({ draft }) => useOfficeSheetClipboard(view, 's1', draft, true), {
    initialProps: { draft: { 'cell:s1:B2': 'first' } }
  });
  act(() => hook.result.current.copy(event(), 'A1:B2'));
  await act(async () => {
    finish(response());
  });
  await waitFor(() => expect(hook.result.current.state.kind).toBe('ready'));
  hook.rerender({ draft: { 'cell:s1:B2': 'second' } });
  const retry = event();
  act(() => hook.result.current.copy(retry, 'A1:B2'));
  expect(retry.clipboardData.setData).not.toHaveBeenCalled();
  expect(invokeOffice).toHaveBeenCalledTimes(2);
  await act(async () => {
    finish(response());
  });
});

it.each([{ version: 4 }, { digest: 'different-bytes' }])(
  'cancels a pending clipboard write when the same workbook revision changes (%o)',
  async (patch) => {
    const hook = renderHook(({ document }) => useOfficeSheetClipboard(document, 's1', {}, true), {
      initialProps: { document: view }
    });
    act(() => hook.result.current.copy(event(), 'A1:B2'));
    const payload = write.mock.calls[0][0][0].data['text/plain'];
    const signal = vi.mocked(invokeOffice).mock.calls[0]?.[3];
    expect(signal?.aborted).toBe(false);
    hook.rerender({ document: { ...view, ...patch } });
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finish(response());
    });
    await expect(payload).rejects.toThrow();
    expect(hook.result.current.state.kind).toBe('idle');
  }
);
