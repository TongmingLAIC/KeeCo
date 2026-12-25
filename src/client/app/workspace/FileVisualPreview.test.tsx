import { FileBytesPreviewContext } from '@keeco/shared/pluginUI/filePreviews';
import { Blob as NodeBlob } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  FileTextPreview,
  FileVisualPreview,
  parseDelimitedText
} from '../../components/advanced/resourceDocument/FileVisualPreview';
import { FilePreviewDialog } from './FilePreviewDialog';
import { ApiError } from '../../shared/api/errors';
import { FilePreviewContent } from './FilePreviewContent';
import { MOBILE_FORM_QUERY } from '../../shared/hooks/useMobileForm';
const pdfEngine = vi.hoisted(() => ({ getDocument: vi.fn(), destroy: vi.fn() }));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.test.mjs' }));
vi.mock('pdfjs-dist', () => ({
  getDocument: pdfEngine.getDocument,
  GlobalWorkerOptions: { workerSrc: '' }
}));
const officeRender = vi.hoisted(() => vi.fn());
vi.mock('@keeco/plugins/documents/client/OfficePreview', () => ({
  OfficePreviewSurface: (props: Record<string, unknown>) => {
    officeRender(props);
    return <div>Office</div>;
  }
}));
const readBlob = vi.hoisted(() => vi.fn());
vi.mock('../../shared/api/agentAttachments', () => ({ readAgentAttachmentBlob: readBlob }));
beforeEach(() => {
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it('hides old content immediately and ignores a late read when the resource changes', async () => {
  let finishOld!: (blob: Blob) => void;
  const oldRead = vi.fn(
    () =>
      new Promise<Blob>((resolve) => {
        finishOld = resolve;
      })
  );
  const newRead = vi.fn(async () => new NodeBlob(['current']) as Blob);
  const { rerender } = render(
    <FileVisualPreview sourceKey="old" name="same.txt" mediaType="text/plain" loadBlob={oldRead} />
  );
  rerender(
    <FileVisualPreview sourceKey="new" name="same.txt" mediaType="text/plain" loadBlob={newRead} />
  );
  await screen.findByText('current');
  finishOld(new NodeBlob(['stale']) as Blob);
  await waitFor(() => expect(screen.queryByText('stale')).toBeNull());
  expect(screen.getByText('current')).toBeTruthy();
});
it.each(['docx', 'xlsx', 'pptx', 'pdf'])(
  'uses the existing Office editor and host actions for %s attachments',
  async (extension) => {
    const actions = document.createElement('div');
    render(
      <FilePreviewContent
        entry={{
          id: 'attachment',
          kind: 'attachment',
          name: `sample.${extension}`,
          mediaType: 'application/octet-stream',
          sizeBytes: 20,
          version: null,
          updatedAt: ''
        }}
        onClose={vi.fn()}
        onFailure={vi.fn()}
        actionsContainer={actions}
      />
    );
    await screen.findByText('Office');
    expect(officeRender).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: 'attachment',
        name: `sample.${extension}`,
        actionsContainer: actions
      })
    );
    expect(readBlob).not.toHaveBeenCalled();
  }
);
it('renders existing PDF bytes through the shared canvas engine with contextual page controls', async () => {
  const failure = vi.fn();
  let finishSecondPage!: () => void;
  const secondPage = new Promise<void>((resolve) => {
    finishSecondPage = resolve;
  });
  const fetchAgain = vi.fn().mockRejectedValue(new Error('Blob URL fetch unavailable'));
  vi.stubGlobal('fetch', fetchAgain);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private notify: (entries: unknown[]) => void) {}
      observe() {
        this.notify([{ contentRect: { width: 600, height: 400 } }]);
      }
      disconnect() {}
    }
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as CanvasRenderingContext2D
  );
  pdfEngine.destroy.mockResolvedValue(undefined);
  pdfEngine.getDocument.mockReturnValue({
    destroy: pdfEngine.destroy,
    promise: Promise.resolve({
      numPages: 2,
      getPage: async (page: number) => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 400 * scale
        }),
        render: () => ({
          promise: page === 2 ? secondPage : Promise.resolve(),
          cancel: vi.fn()
        })
      })
    })
  });
  const mounted = render(
    <FileVisualPreview
      name="document.pdf"
      mediaType="application/pdf"
      sizeBytes={20}
      loadBlob={vi.fn().mockResolvedValue(new NodeBlob(['%PDF-existing']))}
      onFailure={failure}
    />
  );
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  expect(document.querySelector('iframe')).toBeNull();
  expect(new TextDecoder().decode(pdfEngine.getDocument.mock.calls[0][0].data)).toBe(
    '%PDF-existing'
  );
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'PDF 上一页' }).disabled).toBe(true);
  expect(screen.getByText('1 / 2')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'PDF 下一页' }));
  expect(screen.queryByRole('img', { name: 'PDF 第 2 页' })).toBeNull();
  expect(screen.getByText('正在载入 PDF 页面…')).toBeTruthy();
  await act(async () => finishSecondPage());
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 2 页' }).getAttribute('aria-busy')).toBe('false')
  );
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'PDF 下一页' }).disabled).toBe(true);
  expect(screen.getByText('2 / 2')).toBeTruthy();
  expect(failure).not.toHaveBeenCalled();
  expect(fetchAgain).not.toHaveBeenCalled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  mounted.unmount();
  expect(pdfEngine.destroy).toHaveBeenCalled();
});
it('renders SVG as an image and releases the object URL', async () => {
  const failure = vi.fn();
  const view = render(
    <FileVisualPreview
      name="preview.svg"
      mediaType="image/svg+xml"
      sizeBytes={80}
      loadBlob={vi.fn().mockResolvedValue(new Blob(['<svg><script>alert(1)</script></svg>']))}
      onFailure={failure}
    />
  );
  const image = await screen.findByRole('img', { name: 'preview.svg' });
  expect(image.getAttribute('src')).toBe('blob:preview');
  expect(document.querySelector('.file-visual-canvas script')).toBeNull();
  fireEvent.error(image);
  expect(failure).toHaveBeenCalledWith(expect.stringContaining('无法渲染'));
  view.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
});
it('renders HTML in an isolated frame and Markdown without raw HTML execution', async () => {
  const blob = { size: 80, text: async () => '<h1>Chart</h1><script>window.run=1</script>' };
  const view = render(
    <FileVisualPreview
      name="chart.html"
      mediaType="text/html"
      sizeBytes={80}
      loadBlob={vi.fn().mockResolvedValue(blob)}
      onFailure={vi.fn()}
    />
  );
  const frame = await screen.findByTitle('网页预览：chart.html');
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame.getAttribute('src')).toBe('/api/self/v1/files/render-html');
  view.unmount();
  render(
    <FileVisualPreview
      name="notes.md"
      mediaType="text/markdown"
      sizeBytes={80}
      loadBlob={vi
        .fn()
        .mockResolvedValue({ size: 80, text: async () => '# Notes\n<script>alert(1)</script>' })}
      onFailure={vi.fn()}
    />
  );
  expect(await screen.findByRole('heading', { name: 'Notes' })).toBeTruthy();
  expect(document.querySelector('.file-visual-markdown script')).toBeNull();
});
it.each([403, 404, 503])(
  'only exposes attachment actions after a successful read (%i)',
  async (status) => {
    let fail!: (reason: Error) => void;
    readBlob.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      })
    );
    const show = (id: string) => (
      <FilePreviewDialog
        entry={{
          id,
          kind: 'attachment',
          name: 'notes.txt',
          mediaType: 'text/plain',
          version: null
        }}
        onClose={vi.fn()}
        registerCloseGuard={vi.fn()}
      />
    );
    const { rerender } = render(show('first'));
    const download = () => screen.queryByRole('button', { name: '下载附件' });
    await waitFor(() => expect(readBlob).toHaveBeenCalledOnce());
    expect(download()).toBeNull();
    fail(new ApiError(status, 'internal stack details'));
    const failure = await screen.findByRole('alert');
    expect(failure.textContent).not.toContain('internal stack details');
    expect(download()).toBeNull();
    const retry = screen.queryByRole('button', { name: '重试文件预览' });
    readBlob.mockResolvedValueOnce(new NodeBlob(['新内容']));
    if (status === 503) {
      fireEvent.click(retry!);
    } else {
      expect(retry).toBeNull();
      expect(failure.textContent).toContain(status === 403 ? '暂无查看权限' : '此文件已移除');
      rerender(show('another'));
    }
    await screen.findByText('新内容');
    expect(download()).toBeTruthy();
  }
);

it('lets a registered viewer render a custom file type using the supplied bytes', async () => {
  const read = vi.fn(async () => new NodeBlob([new Uint8Array([1, 2, 3])]) as Blob);
  render(
    <FileBytesPreviewContext.Provider
      value={(_name, type) =>
        type === 'application/x-chart'
          ? ({ bytes }) => <output>{bytes.join(',')}</output>
          : undefined
      }
    >
      <FilePreviewDialog
        entry={{
          id: 'file',
          kind: 'attachment',
          name: 'costs.chart',
          mediaType: 'application/x-chart',
          sizeBytes: 3,
          updatedAt: '',
          version: null
        }}
        source={{ read, download: vi.fn() }}
        onClose={vi.fn()}
        registerCloseGuard={vi.fn()}
      />
    </FileBytesPreviewContext.Provider>
  );
  expect(await screen.findByText('1,2,3')).toBeTruthy();
  expect(read).toHaveBeenCalledOnce();
  expect(readBlob).not.toHaveBeenCalled();
});

it('keeps file identity and shared failure actions visible for unsupported formats without reading bytes', () => {
  render(
    <FilePreviewDialog
      entry={{
        id: 'file',
        kind: 'attachment',
        name: 'archive.zip',
        mediaType: 'application/zip',
        sizeBytes: 4,
        updatedAt: '',
        version: null
      }}
      onClose={vi.fn()}
      registerCloseGuard={vi.fn()}
    />
  );
  expect(screen.getByRole('dialog', { name: 'archive.zip' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '下载附件' })).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('暂时无法预览');
  expect(screen.queryByText('此格式暂不支持在线预览，可下载后打开。')).toBeNull();
  expect(readBlob).not.toHaveBeenCalled();
});
it('opens a phone attachment reader with a labelled back action and Escape support', () => {
  const match = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...match(query),
    matches: query === MOBILE_FORM_QUERY
  }));
  const close = vi.fn();
  render(
    <FilePreviewDialog
      entry={{
        id: 'file',
        kind: 'attachment',
        name: 'archive.zip',
        mediaType: 'application/zip',
        sizeBytes: 4,
        updatedAt: '',
        version: null
      }}
      onClose={close}
      registerCloseGuard={vi.fn()}
    />
  );
  const dialog = screen.getByRole('dialog', { name: 'archive.zip' });
  expect(screen.getByRole('heading', { name: 'archive.zip' })).toBeTruthy();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect(close).toHaveBeenCalledOnce();
  close.mockClear();
  expect(screen.getByRole('alert').textContent).toContain('此文件格式目前无法渲染');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();
  expect(readBlob).not.toHaveBeenCalled();
});
it('reports large files before loading and handles quoted CSV cells and multiline values', async () => {
  const failure = vi.fn(),
    load = vi.fn();
  render(
    <FileVisualPreview
      name="large.json"
      mediaType="application/json"
      sizeBytes={100 * 1024 * 1024}
      loadBlob={load}
      onFailure={failure}
    />
  );
  await waitFor(() => expect(failure).toHaveBeenCalled());
  expect(load).not.toHaveBeenCalled();
  expect(
    parseDelimitedText('\uFEFF"name, label",value\r\n"a,b","one\ntwo"\r\nlast,"say ""hi"""')
  ).toEqual([
    ['name, label', 'value'],
    ['a,b', 'one\ntwo'],
    ['last', 'say "hi"']
  ]);
});

it('keeps literal quotes and subsequent rows visible in TSV preview', () => {
  render(
    <FileTextPreview
      name="inventory.tsv"
      kind="table"
      text={'item\tstatus\n15" monitor\tin stock\nkeyboard\tsold out'}
    />
  );

  expect(screen.getAllByRole('row')).toHaveLength(3);
  expect(screen.getByRole('cell', { name: '15" monitor' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: 'sold out' })).toBeTruthy();
});

it('formats compact JSON in the file preview without changing values or dropping keys', async () => {
  const json = '{"id":9223372036854775807,"n":1e-999,"label":"  keep  ","id":9007199254740993}';
  render(
    <FileVisualPreview
      name="ids.json"
      mediaType="application/json"
      loadBlob={async () => new NodeBlob([json], { type: 'application/json' }) as Blob}
    />
  );

  const preview = await screen.findByRole('region', { name: 'ids.json 源码' });
  expect(preview.querySelector('code')?.textContent).toBe(
    '{\n  "id": 9223372036854775807,\n  "n": 1e-999,\n  "label": "  keep  ",\n  "id": 9007199254740993\n}'
  );
});

it('renders a final CSV row containing an empty quoted field', () => {
  render(<FileTextPreview name="notes.csv" kind="table" text={'note\r\n""'} />);

  expect(screen.getAllByRole('row')).toHaveLength(2);
  expect(screen.getByRole('cell').textContent).toBe('');
});

it('opens mutable Markdown in the shared editor even when the directory includes a preview snippet', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  try {
    render(
      <FilePreviewDialog
        entry={{
          id: 'source',
          kind: 'document',
          name: 'note.md',
          mediaType: 'text/markdown',
          sizeBytes: 10,
          version: 1,
          updatedAt: '',
          preview: '# My note'
        }}
        onClose={vi.fn()}
        registerCloseGuard={vi.fn()}
      />
    );
    expect(await screen.findByText('Office')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'My note' })).toBeNull();
    expect(readBlob).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
