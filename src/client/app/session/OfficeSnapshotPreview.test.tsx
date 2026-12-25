import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ResourceViewer as OfficeSnapshotPreview } from './ResourceViewer';
import { renderWithApplicationUI } from '../test/applicationUI';
const render = renderWithApplicationUI(['keeco.office']);
import { readSessionResourceSnapshot } from './sessionApi';
import type { OfficeDocument } from '@keeco/shared/api/types/office';

const open = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@keeco/plugins/documents/client/OfficePreview', () => ({
  useOfficePreview: () => ({ officeWorkspaceAvailable: true, openOfficePreview: open })
}));
vi.mock('./sessionApi', () => ({ readSessionResourceSnapshot: vi.fn() }));
const digest = 'a'.repeat(64);
const description = {
  documentId: 'doc',
  documentVersion: 1,
  name: '方案.docx',
  digest: `sha256:${digest}`,
  contentLength: 100
};
const version = (version = 1): OfficeDocument => ({
  documentId: 'doc',
  version,
  digest,
  format: 'docx',
  result: {
    inspect: {
      kind: 'docx',
      blocks: [
        {
          blockId: 'p1',
          type: 'paragraph',
          text: version === 1 ? '第一版的原始内容' : '当前版本的新内容'
        }
      ]
    }
  }
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readSessionResourceSnapshot).mockResolvedValue(version());
});
afterEach(cleanup);

it('keeps explicit zero paragraph spacing and indentation from the saved Word document', async () => {
  const doc = version();
  doc.result!.inspect!.blocks![0]!.format = {
    firstLineChars: 0,
    spaceBeforePt: 0,
    spaceAfterPt: 0,
    lineSpacingPercent: (20 / 12) * 100
  };
  vi.mocked(readSessionResourceSnapshot).mockResolvedValue(doc);
  render(
    <OfficeSnapshotPreview
      sessionId="session"
      resourceId="document:doc"
      versionRef="v1"
      description={description}
    />
  );
  const paragraph = (await screen.findByText('第一版的原始内容')).closest('p')!;
  expect(paragraph.style.marginTop).toBe('0pt');
  expect(paragraph.style.marginBottom).toBe('0pt');
  expect(paragraph.style.textIndent).toBe('0em');
  expect(Number(paragraph.style.lineHeight)).toBeCloseTo(20 / 12);
});

it('shows the exact read-only Word revision and opens its existing live document only when requested', async () => {
  render(
    <OfficeSnapshotPreview
      sessionId="session"
      resourceId="document:doc"
      versionRef="v1"
      description={description}
    />
  );
  await screen.findByText('第一版的原始内容');
  expect(screen.getByText('文档快照 · v1 · 只读')).toBeTruthy();
  expect(document.querySelector('[contenteditable]')).toBeNull();
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(readSessionResourceSnapshot).toHaveBeenCalledWith(
    'session',
    'document:doc',
    'v1',
    'word',
    'inspect',
    undefined,
    expect.any(AbortSignal)
  );
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '打开当前文档' }));
  await waitFor(() => expect(open).toHaveBeenCalledWith({ documentId: 'doc', name: '方案.docx' }));
});

it('refuses a live revision returned in place of the requested snapshot', async () => {
  vi.mocked(readSessionResourceSnapshot).mockResolvedValue(version(2));
  render(
    <OfficeSnapshotPreview
      sessionId="session"
      resourceId="document:doc"
      versionRef="v1"
      description={description}
    />
  );
  expect((await screen.findByRole('alert')).textContent).toContain('暂时无法读取这份快照');
  expect(screen.queryByText('当前版本的新内容')).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it('recovers from a read failure by requesting the same immutable version', async () => {
  vi.mocked(readSessionResourceSnapshot).mockRejectedValueOnce(new Error('offline'));
  render(
    <OfficeSnapshotPreview
      sessionId="session"
      resourceId="document:doc"
      versionRef="v1"
      description={description}
    />
  );
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '重试读取快照' }));
  await screen.findByText('第一版的原始内容');
  expect(readSessionResourceSnapshot).toHaveBeenCalledTimes(2);
  expect(vi.mocked(readSessionResourceSnapshot).mock.calls.every((call) => call[2] === 'v1')).toBe(
    true
  );
  expect(open).not.toHaveBeenCalled();
});

it('navigates distant spreadsheet regions and worksheets within the same snapshot without editable cells', async () => {
  const book: OfficeDocument = {
    ...version(),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          { sheetId: 'sheet1', name: '预算', rowCount: 100, cells: [] },
          { sheetId: 'sheet2', name: '说明', rowCount: 100, cells: [] }
        ]
      }
    }
  };
  vi.mocked(readSessionResourceSnapshot).mockImplementation(
    async (_s, _r, _v, _kind, _op, target) => {
      if (!target?.target || typeof target.target !== 'object' || !('sheetId' in target.target))
        return book;
      const sheetTarget = target.target as { sheetId: string; rowStart: number };
      const sheet = book.result!.inspect!.sheets!.find(
        (item) => item.sheetId === sheetTarget.sheetId
      )!;
      return {
        ...book,
        result: {
          inspect: {
            kind: 'xlsx',
            sheets: [
              {
                ...sheet,
                cells: [
                  {
                    cell: sheetTarget.rowStart === 51 ? 'AA77' : 'A1',
                    value: `${sheet.name}第一版原值`,
                    editable: false
                  }
                ]
              }
            ]
          }
        }
      };
    }
  );
  render(
    <OfficeSnapshotPreview
      sessionId="session"
      resourceId="document:doc"
      versionRef="v1"
      description={{ ...description, name: '预算.xlsx' }}
    />
  );
  await screen.findByText('预算第一版原值');
  fireEvent.change(screen.getByRole('textbox', { name: '快照单元格地址' }), {
    target: { value: 'AA77' }
  });
  fireEvent.click(screen.getByRole('button', { name: '定位' }));
  await waitFor(() =>
    expect(readSessionResourceSnapshot).toHaveBeenLastCalledWith(
      'session',
      'document:doc',
      'v1',
      'sheet',
      'inspect',
      {
        target: { sheetId: 'sheet1', rowStart: 51, columnStart: 21, rowCount: 50, columnCount: 20 }
      },
      expect.any(AbortSignal)
    )
  );
  await screen.findByText('预算第一版原值');
  fireEvent.click(screen.getByRole('button', { name: '说明' }));
  await screen.findByText('说明第一版原值');
  expect(document.querySelector('[contenteditable]')).toBeNull();
  expect(screen.getAllByRole('textbox')).toHaveLength(1);
  expect(vi.mocked(readSessionResourceSnapshot).mock.calls.every((call) => call[2] === 'v1')).toBe(
    true
  );
});

it('keeps PPT renders pinned and ignores an older page arriving after navigation', async () => {
  let finish!: (view: OfficeDocument) => void;
  const deck: OfficeDocument = {
    ...version(),
    format: 'pptx',
    result: {
      inspect: {
        kind: 'pptx',
        slides: [
          { slideId: 'one', elements: [] },
          { slideId: 'two', elements: [] }
        ]
      }
    }
  };
  vi.mocked(readSessionResourceSnapshot).mockImplementation(
    async (_s, _r, _v, _kind, operation, target) => {
      if (operation === 'inspect') return deck;
      if (target?.slideId === 'one')
        return new Promise((resolve) => {
          finish = resolve;
        });
      return { ...deck, result: { svg: '<svg>旧版第二页</svg>' } };
    }
  );
  render(
    <OfficeSnapshotPreview
      sessionId="session"
      resourceId="document:doc"
      versionRef="v1"
      description={{ ...description, name: '方案.pptx' }}
    />
  );
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  const image = await screen.findByRole('img', { name: '快照第 2 页' });
  await act(async () => finish({ ...deck, result: { svg: '<svg>旧版第一页</svg>' } }));
  expect(decodeURIComponent(image.getAttribute('src')!)).toContain('旧版第二页');
  expect(vi.mocked(readSessionResourceSnapshot).mock.calls.every((call) => call[2] === 'v1')).toBe(
    true
  );
});

it('cancels in-flight Word snapshot embedded image reads when closed', async () => {
  let imageSignal: AbortSignal | undefined;
  vi.mocked(readSessionResourceSnapshot).mockImplementation(
    async (_session, _resource, _version, _kind, operation, _target, signal) => {
      if (operation === 'inspect') {
        return {
          ...version(),
          result: {
            inspect: {
              kind: 'docx',
              blocks: [
                {
                  blockId: 'p1',
                  type: 'paragraph',
                  text: '图前',
                  images: [
                    {
                      imageId: 'img-1',
                      textOffset: 2,
                      alt: '快照图片',
                      placement: 'inline',
                      previewable: true
                    }
                  ]
                }
              ]
            }
          }
        };
      }
      imageSignal = signal;
      return new Promise(() => {});
    }
  );
  const mounted = render(
    <OfficeSnapshotPreview
      sessionId="session"
      resourceId="document:doc"
      versionRef="v1"
      description={description}
    />
  );
  await waitFor(() => expect(imageSignal).toBeDefined());
  expect(imageSignal?.aborted).toBe(false);
  mounted.unmount();
  expect(imageSignal?.aborted).toBe(true);
});

it('binds snapshot requests to the session transport and the authorized revision', async () => {
  const { createSessionApi } = await vi.importActual<typeof import('./sessionApi')>('./sessionApi');
  const request = vi.fn().mockResolvedValue(version());
  const { readSessionResourceSnapshot: read } = createSessionApi({
    apiRequest: request,
    apiResponse: vi.fn(),
    apiCommand: vi.fn(),
    apiGet: vi.fn()
  });
  const signal = new AbortController().signal;
  await read(
    'session',
    'document:doc',
    'v1',
    'word',
    'inspect',
    {
      resourceId: 'document:other',
      versionRef: 'v2',
      operation: 'edit'
    },
    signal
  );
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/v1/sessions/session/resource-office-view', {
    method: 'POST',
    body: { resourceId: 'document:doc', versionRef: 'v1', operation: 'inspect' },
    signal
  });
  await expect(read('session', 'document:doc', 'v1', 'word', 'edit')).rejects.toThrow(
    'unsupported_snapshot_operation'
  );
  expect(request).toHaveBeenCalledTimes(1);
});
