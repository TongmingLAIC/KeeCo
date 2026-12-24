import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invokeOffice, listOfficeProposals } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument, type OfficeSelection } from '@keeco/shared/api/types/office';
import { useCallback, useMemo, useState } from 'react';
import {
  OfficeReferenceSettingsProvider,
  useOfficeReferenceSettings
} from './OfficeReferenceSettings';
import { OfficeDocumentEditor } from './OfficeDocumentEditor';
import { ContentLoadingBoundary } from '@keeco/components/basic/ContentLoadingBoundary';
import { OfficePdfReadingBar } from './OfficePdfReadingBar';
import { EditorDraftScope } from '@keeco/shared/pluginUI/editorDraftStorage';
import { OfficeViewActive } from './officeViewState';

vi.mock('@keeco/shared/interfaceCopy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/interfaceCopy')>();
  return {
    ...actual,
    interfaceCopy: (
      message: string,
      values: Record<string, string | number | null | undefined> = {}
    ) => message.replace(/{{(\w+)}}/g, (match, key: string) => String(values[key] ?? match))
  };
});

const pdfEngine = vi.hoisted(() => ({
  getDocument: vi.fn(),
  render: vi.fn(),
  destroy: vi.fn(),
  textRender: vi.fn()
}));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.test.mjs' }));
vi.mock('pdfjs-dist', () => ({
  getDocument: pdfEngine.getDocument,
  TextLayer: class {
    textDivs: HTMLElement[] = [];
    textContentItemsStr: string[] = [];
    constructor(private options: { container: HTMLElement; textContentSource: string }) {}
    async render() {
      await pdfEngine.textRender(this.options);
      const span = document.createElement('span');
      span.textContent = this.options.container.textContent;
      this.options.container.replaceChildren(span);
      this.textDivs = [span];
      this.textContentItemsStr = [span.textContent ?? ''];
    }
    cancel() {}
  },
  GlobalWorkerOptions: { workerSrc: '' }
}));
vi.mock('@keeco/plugins/documents/client/api/office', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/plugins/documents/client/api/office')>();
  return {
    ...actual,
    invokeOffice: vi.fn(),
    fetchOfficeCapabilities: vi.fn(async () => ({})),
    listOfficeProposals: vi.fn(),
    downloadOfficeAttachment: vi.fn()
  };
});
vi.mock('@keeco/shared/api/agentAttachments', () => ({ downloadAgentAttachment: vi.fn() }));

let documentView: OfficeDocument;
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  documentView = {
    documentId: 'pdf',
    version: 2,
    digest: 'pdf-2',
    format: 'pdf',
    result: {
      inspect: {
        kind: 'pdf',
        pageCount: 2,
        editable: true,
        pages: [1, 2].map((page) => ({
          page,
          widthPt: 600,
          heightPt: 800,
          viewBox: [0, 0, 600, 800],
          rotation: 0,
          annotations:
            page === 1
              ? [
                  {
                    annotationId: '',
                    objectNumber: 9,
                    type: 'Text',
                    text: '原件批注',
                    rect: [20, 20, 38, 38],
                    editable: false
                  }
                ]
              : []
        }))
      }
    }
  };
  vi.mocked(listOfficeProposals).mockResolvedValue([]);
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render'
      ? { ...documentView, result: { pdfBytes: new TextEncoder().encode('%PDF-original-bytes') } }
      : documentView
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 600, height: 800 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver
        );
      }
      disconnect() {}
      unobserve() {}
    }
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as CanvasRenderingContext2D
  );
  pdfEngine.render.mockReturnValue({ promise: Promise.resolve(), cancel: vi.fn() });
  pdfEngine.destroy.mockResolvedValue(undefined);
  pdfEngine.textRender.mockImplementation(async ({ container, textContentSource }) => {
    container.textContent = textContentSource;
  });
  pdfEngine.getDocument.mockReturnValue({
    destroy: pdfEngine.destroy,
    promise: Promise.resolve({
      numPages: 2,
      getPage: async (page: number) => ({
        streamTextContent: () => `原件第 ${page} 页文字`,
        getTextContent: async () => ({ items: [{ str: `原件第 ${page} 页文字` }] }),
        getViewport: ({ scale }: { scale: number }) => ({
          scale,
          width: 600 * scale,
          height: 800 * scale,
          convertToViewportPoint: (x: number, y: number) => [x * scale, (800 - y) * scale],
          convertToPdfPoint: (x: number, y: number) => [x / scale, 800 - y / scale]
        }),
        render: pdfEngine.render
      })
    })
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openPDF() {
  render(<OfficeDocumentEditor documentId="pdf" name="原件.pdf" onClose={() => {}} />);
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
}

it.each(['page', 'region', 'text', 'annotation'] as const)(
  'supports the shared reference card for PDF %s citations without editing the original',
  async (kind) => {
    documentView.result!.inspect!.pages![0]!.annotations[0]!.annotationId = '9R';
    const selection: OfficeSelection = {
      documentId: 'pdf',
      version: 2,
      digest: 'pdf-2',
      format: 'pdf',
      name: '原件.pdf',
      label: kind,
      page: kind === 'annotation' ? 1 : 2,
      ...(kind === 'annotation' ? { annotationId: '9R' } : {}),
      ...(kind === 'text' ? { startCharacter: 2, endCharacter: 5 } : {}),
      ...(kind === 'region'
        ? {
            region: {
              coordinateSpace: 'displayedCropPageTopLeftPt' as const,
              xMinPt: 60,
              yMinPt: 80,
              xMaxPt: 180,
              yMaxPt: 150
            }
          }
        : {})
    };
    function Editor() {
      const [request, setRequest] = useState<{ id: string; selection: OfficeSelection }>();
      const references = useMemo(() => [{ selection, annotations: [] }], []);
      const focus = useCallback(
        (selection: OfficeSelection) => setRequest({ id: 'clicked', selection }),
        []
      );
      useOfficeReferenceSettings({ references, onFocus: focus });
      return (
        <OfficeDocumentEditor
          documentId="pdf"
          name="原件.pdf"
          onClose={() => {}}
          focusRequest={request}
        />
      );
    }
    render(
      <OfficeReferenceSettingsProvider>
        <Editor />
      </OfficeReferenceSettingsProvider>
    );
    const badge = await screen.findByRole('button', { name: '查看 1 处引用' });
    expect(badge.closest('footer')?.getAttribute('aria-label')).toBe('文档状态栏');
    fireEvent.click(badge);
    const item = await screen.findByRole('button', { name: `原件.pdf ${kind}` });
    act(() => item.focus());
    fireEvent.mouseEnter(item);
    const selector =
      kind === 'region'
        ? '.office-pdf-selected-region'
        : kind === 'text'
          ? '.office-pdf-text-layer span'
          : kind === 'annotation'
            ? '[data-pdf-annotation="9R"]'
            : '.office-pdf-page-frame';
    await waitFor(() =>
      expect(document.querySelector(`${selector}.office-reference-pulse`)).toBeTruthy()
    );
    expect(screen.getByRole('img', { name: `PDF 第 ${selection.page} 页` })).toBeTruthy();
    expect(document.activeElement).toBe(item);
    fireEvent.mouseLeave(item.closest('ul')!);
    await waitFor(() => expect(document.querySelector('.office-reference-pulse')).toBeNull());
    fireEvent.click(item);
    await waitFor(() =>
      expect(document.activeElement?.closest('.office-pdf-page-frame')).toBeTruthy()
    );
    if (kind === 'text') expect(window.getSelection()?.toString()).toBe('第 2');
    expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
  }
);

it('keeps PDF page controls below the page and validates page navigation without modifying the file', async () => {
  await openPDF();
  const footer = screen.getByRole('toolbar', { name: 'PDF 阅读导航' });
  expect(footer.closest('.office-preview-stage')?.classList.contains('is-pdf')).toBe(true);
  const tools = screen.getByRole('toolbar', { name: 'PDF 批注工具' });
  expect(within(tools).queryByRole('textbox', { name: 'PDF 页码' })).toBeNull();
  const address = within(footer).getByRole('textbox', { name: 'PDF 页码' }) as HTMLInputElement;
  expect(within(footer).getByRole('button', { name: 'PDF 第一页' }).hasAttribute('disabled')).toBe(
    true
  );
  fireEvent.change(address, { target: { value: '01' } });
  fireEvent.submit(address.closest('form')!);
  expect(address.value).toBe('1');
  fireEvent.change(address, { target: { value: '0x2' } });
  fireEvent.submit(address.closest('form')!);
  expect(address.value).toBe('1');
  fireEvent.change(address, { target: { value: '99' } });
  fireEvent.submit(address.closest('form')!);
  expect(address.value).toBe('1');
  fireEvent.click(within(footer).getByRole('button', { name: 'PDF 最后一页' }));
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  expect(address.value).toBe('2');
  expect(
    within(footer).getByRole('button', { name: 'PDF 最后一页' }).hasAttribute('disabled')
  ).toBe(true);
  fireEvent.click(within(footer).getByRole('button', { name: 'PDF 第一页' }));
  await screen.findByRole('region', { name: 'PDF 第 1 页文字，可选择复制' });
  // Thumbnails are a live view control now, not a disabled placeholder.
  expect(within(footer).getByRole('button', { name: '缩略图' }).hasAttribute('disabled')).toBe(
    false
  );
  // Zoom is a live view control, not a placeholder: it renders enabled and
  // changes only the reading scale, never the file.
  expect(within(footer).getByRole('button', { name: 'PDF 放大' }).hasAttribute('disabled')).toBe(
    false
  );
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('opens the print preview from the toolbar and prints without editing the file', async () => {
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  await openPDF();
  fireEvent.click(screen.getByRole('button', { name: '打印' }));
  const dialog = await screen.findByRole('dialog', { name: '打印预览' });
  expect(within(dialog).getByText('共 2 页')).toBeTruthy();
  // One canvas per page is laid out for the browser to paginate.
  await waitFor(() => expect(dialog.querySelectorAll('canvas[data-print-page]').length).toBe(2));
  fireEvent.click(within(dialog).getByRole('button', { name: '打印' }));
  expect(print).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭预览' }));
  expect(screen.queryByRole('dialog', { name: '打印预览' })).toBeNull();
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
  print.mockRestore();
});

it('finds text on the current page and steps to the next page without editing the file', async () => {
  await openPDF();
  fireEvent.click(screen.getByRole('button', { name: '查找' }));
  const field = (await screen.findByRole('textbox', { name: '查找内容' })) as HTMLInputElement;
  fireEvent.change(field, { target: { value: '第' } });
  // Page 1 text is "原件第 1 页文字"; "第" also appears on page 2, so the total spans pages.
  expect(await screen.findByText('第 1/2 处')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下一处' }));
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  expect(screen.getByText('第 2/2 处')).toBeTruthy();
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('shows a match total when the current PDF page has no result', async () => {
  await import('./OfficePdfEditor');
  await openPDF();
  fireEvent.click(screen.getByRole('button', { name: 'PDF 最后一页' }));
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });

  fireEvent.click(screen.getByRole('button', { name: '查找' }));
  const search = await screen.findByRole('search', { name: '在 PDF 中查找' });
  const field = within(search).getByRole('textbox', { name: '查找内容' });
  fireEvent.change(field, { target: { value: '1' } });
  await waitFor(() => expect(within(search).getByRole('status').textContent).toBe('1 个匹配'));
  fireEvent.click(within(search).getByRole('button', { name: '上一处' }));
  await screen.findByRole('region', { name: 'PDF 第 1 页文字，可选择复制' });
  await within(search).findByText('第 1/1 处');

  fireEvent.change(field, { target: { value: '2' } });
  await within(search).findByText('1 个匹配');
  fireEvent.click(within(search).getByRole('button', { name: '下一处' }));
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  await within(search).findByText('第 1/1 处');
});

it('zooms the PDF reading view without modifying the file', async () => {
  await openPDF();
  const footer = screen.getByRole('toolbar', { name: 'PDF 阅读导航' });
  const zoomIn = within(footer).getByRole('button', { name: 'PDF 放大' });
  const zoomOut = within(footer).getByRole('button', { name: 'PDF 缩小' });
  expect((zoomIn as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(zoomIn);
  // 1.2x of the fit scale, shown as a percentage.
  expect(within(footer).getByText('120%')).toBeTruthy();
  fireEvent.click(zoomOut);
  expect(within(footer).getByText(/^(适应页面|100%)$/)).toBeTruthy();
  // Zoom never issues an edit.
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('restores fit-to-page in one action after changing the PDF zoom', async () => {
  await openPDF();
  const footer = within(screen.getByRole('toolbar', { name: 'PDF 阅读导航' }));
  const fit = footer.getByRole('button', { name: '适应页面' });
  const originalLabel = fit.textContent;
  const zoomIn = footer.getByRole('button', { name: 'PDF 放大' });
  fireEvent.click(zoomIn);
  fireEvent.click(zoomIn);
  expect(fit.textContent).toBe('144%');

  fireEvent.click(fit);
  expect(fit.textContent).toBe(originalLabel);
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('shows a stable PDF reading footer for a single read-only page without a save action', async () => {
  documentView.result!.inspect!.pageCount = 1;
  documentView.result!.inspect!.editable = false;
  const task = pdfEngine.getDocument.getMockImplementation()!();
  const pdf = await task.promise;
  pdfEngine.getDocument.mockReturnValue({
    ...task,
    promise: Promise.resolve({ ...pdf, numPages: 1 })
  });
  await openPDF();
  const footer = screen.getByRole('toolbar', { name: 'PDF 阅读导航' });
  expect(
    (within(footer).getByRole('textbox', { name: 'PDF 页码' }) as HTMLInputElement).value
  ).toBe('1');
  expect(within(footer).getByRole('button', { name: 'PDF 下一页' }).hasAttribute('disabled')).toBe(
    true
  );
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(screen.queryByRole('button', { name: '添加原件批注' })).toBeNull();
});

it('renders original PDF bytes instead of extracted text and does not auto-select unnamed imported notes', async () => {
  await openPDF();
  expect(invokeOffice).toHaveBeenCalledWith(
    'render',
    { documentId: 'pdf', targetVersion: 2 },
    undefined,
    expect.any(AbortSignal)
  );
  expect(new TextDecoder().decode(pdfEngine.getDocument.mock.calls[0][0].data)).toBe(
    '%PDF-original-bytes'
  );
  expect(screen.queryByRole('navigation', { name: '幻灯片缩略图' })).toBeNull();
  expect(screen.queryByRole('button', { name: '删除此批注' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '批注：原件批注' }));
  expect(screen.queryByRole('button', { name: '删除此批注' })).toBeNull();
});

it('keeps native page rendering usable when the selectable text layer fails', async () => {
  pdfEngine.textRender.mockRejectedValueOnce(new Error('Text decoder unavailable'));
  await openPDF();
  expect(await screen.findByText('此页文字层无法载入，仍可阅读原件。')).toBeTruthy();
  expect(screen.getByRole('img', { name: 'PDF 第 1 页' })).toBeTruthy();
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('restores the last PDF page after closing and reopening, isolated by account scope', async () => {
  const editor = (scope: string) => (
    <EditorDraftScope.Provider value={scope}>
      <OfficeDocumentEditor documentId="pdf" name="原件.pdf" onClose={() => {}} />
    </EditorDraftScope.Provider>
  );
  const opened = render(editor('account-one'));
  await screen.findByRole('region', { name: 'PDF 第 1 页文字，可选择复制' });
  expect(screen.getByRole('button', { name: 'PDF 上一页' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'PDF 下一页' }));
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  expect(screen.getByRole('button', { name: 'PDF 下一页' }).hasAttribute('disabled')).toBe(true);
  opened.unmount();
  const reopened = render(editor('account-one'));
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  reopened.unmount();
  render(editor('account-two'));
  await screen.findByRole('region', { name: 'PDF 第 1 页文字，可选择复制' });
});

it('pages through the PDF with PageUp, PageDown, Home and End keys', async () => {
  await openPDF();
  const frame = screen.getByLabelText('PDF 第 1 页阅读区');
  fireEvent.keyDown(frame, { key: 'PageDown' });
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  // Already on the last page, so PageDown does nothing.
  fireEvent.keyDown(screen.getByLabelText('PDF 第 2 页阅读区'), { key: 'PageDown' });
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  fireEvent.keyDown(screen.getByLabelText('PDF 第 2 页阅读区'), { key: 'Home' });
  await screen.findByRole('region', { name: 'PDF 第 1 页文字，可选择复制' });
  fireEvent.keyDown(screen.getByLabelText('PDF 第 1 页阅读区'), { key: 'End' });
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  fireEvent.keyDown(screen.getByLabelText('PDF 第 2 页阅读区'), { key: 'PageUp' });
  await screen.findByRole('region', { name: 'PDF 第 1 页文字，可选择复制' });
});

it('keeps note drafts across page navigation and saves the captured PDF coordinates on the same version', async () => {
  await openPDF();
  fireEvent.click(screen.getByRole('button', { name: '添加原件批注' }));
  fireEvent.click(screen.getByRole('img', { name: 'PDF 第 1 页' }), { clientX: 120, clientY: 200 });
  fireEvent.change(screen.getByRole('textbox', { name: 'PDF 批注内容' }), {
    target: { value: '请核对数字' }
  });
  expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'PDF 下一页' }));
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 2 页' }).getAttribute('aria-busy')).toBe('false')
  );
  fireEvent.click(screen.getByRole('button', { name: 'PDF 上一页' }));
  fireEvent.click(await screen.findByRole('button', { name: '编辑草稿批注：请核对数字' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'PDF 批注内容' }), {
    target: { value: '请核对合计' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        documentId: 'pdf',
        commands: [
          expect.objectContaining({
            type: 'addPdfNote',
            page: 1,
            xPt: 120,
            yPt: 600,
            text: '请核对合计'
          })
        ]
      }),
      expect.any(String)
    )
  );
});

it('rotates the current PDF page both clockwise and counter-clockwise', async () => {
  documentView.result!.inspect!.pageRotationEditable = true;
  await openPDF();
  fireEvent.click(screen.getByRole('button', { name: '逆时针旋转页面' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        documentId: 'pdf',
        commands: [{ type: 'rotatePdfPage', page: 1, degrees: -90 }]
      }),
      expect.any(String)
    )
  );
  fireEvent.click(screen.getByRole('button', { name: '旋转页面' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        documentId: 'pdf',
        commands: [{ type: 'rotatePdfPage', page: 1, degrees: 90 }]
      }),
      expect.any(String)
    )
  );
});

it('continues typing into the same native note after a save instead of creating a duplicate', async () => {
  const writes: Record<string, unknown>[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'transact') {
      const command = (input.commands as Record<string, unknown>[])[0]!;
      writes.push(command);
      documentView = {
        ...documentView,
        version: documentView.version + 1,
        digest: `saved-${writes.length}`,
        result: {
          inspect: {
            ...documentView.result!.inspect!,
            createdPdfNotes:
              command.type === 'addPdfNote'
                ? [{ clientRef: String(command.clientRef), annotationId: '12R' }]
                : [],
            pages: documentView.result!.inspect!.pages!.map((page) =>
              page.page === 1
                ? {
                    ...page,
                    annotations: [
                      {
                        annotationId: '12R',
                        objectNumber: 12,
                        type: 'Text',
                        text: String(command.text),
                        rect: [120, 600, 142, 622],
                        editable: true
                      }
                    ]
                  }
                : page
            )
          }
        }
      };
    }
    return operation === 'render'
      ? { ...documentView, result: { pdfBytes: new TextEncoder().encode('%PDF-native-note') } }
      : documentView;
  });
  await openPDF();
  fireEvent.click(screen.getByRole('button', { name: '添加原件批注' }));
  fireEvent.click(screen.getByRole('img', { name: 'PDF 第 1 页' }), { clientX: 120, clientY: 200 });
  fireEvent.change(screen.getByRole('textbox', { name: 'PDF 批注内容' }), {
    target: { value: '第一句批注' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'PDF 批注内容' }).hasAttribute('disabled')).toBe(
      false
    )
  );
  fireEvent.change(screen.getByRole('textbox', { name: 'PDF 批注内容' }), {
    target: { value: '第一句批注。继续补充。' }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toEqual({
    type: 'setPdfNote',
    page: 1,
    annotationId: '12R',
    text: '第一句批注。继续补充。'
  });
  expect(documentView.result!.inspect!.pages![0]!.annotations).toHaveLength(1);
  await waitFor(() => expect(screen.queryByRole('button', { name: '保存' })).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '完成批注' }));
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(screen.queryByRole('button', { name: '删除页面' })).toBeNull();
});

it('deletes the current PDF page only after the destructive confirmation', async () => {
  documentView.result!.inspect!.pageStructureEditable = true;
  await openPDF();
  fireEvent.click(screen.getByRole('button', { name: '删除页面' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        documentId: 'pdf',
        commands: [{ type: 'deletePdfPage', page: 1 }]
      }),
      expect.any(String)
    )
  );
});

it('inserts a blank page after the current PDF page without a destructive confirmation', async () => {
  documentView.result!.inspect!.pageStructureEditable = true;
  await openPDF();
  fireEvent.click(screen.getByRole('button', { name: '插入页面' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        documentId: 'pdf',
        commands: [{ type: 'insertPdfPage', page: 1 }]
      }),
      expect.any(String)
    )
  );
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('references the selected native annotation rather than widening to its whole PDF page', async () => {
  const note = documentView.result!.inspect!.pages![0]!.annotations[0]!;
  note.annotationId = '9R';
  note.editable = true;
  const reference = vi.fn();
  render(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      onRequestAgentEdit={reference}
    />
  );
  await screen.findByRole('button', { name: '批注：原件批注' });
  fireEvent.click(screen.getByRole('button', { name: '批注：原件批注' }));
  fireEvent.click(screen.getByRole('button', { name: '引用此批注' }));
  await waitFor(() =>
    expect(reference).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 'pdf',
        page: 1,
        annotationId: '9R',
        version: 2,
        digest: 'pdf-2'
      })
    )
  );
});

it('cites a read-only PDF page without offering to modify its source', async () => {
  documentView.result!.inspect!.editable = false;
  documentView.result!.inspect!.readOnlyCode = 'signed';
  const onReference = vi.fn();
  render(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      onRequestAgentEdit={onReference}
    />
  );
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  expect(screen.getByRole('button', { name: '引用 PDF 页面' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '旋转页面' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '引用本页' }));
  expect(onReference).toHaveBeenCalledWith(
    expect.objectContaining({ documentId: 'pdf', version: 2, digest: 'pdf-2', page: 1 })
  );
  expect(onReference.mock.calls[0][0].region).toBeUndefined();
});

it('does not cite a saved PDF version while a local page edit is unsaved', async () => {
  const onReference = vi.fn();
  render(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      onRequestAgentEdit={onReference}
    />
  );
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  const cite = screen.getByRole('button', { name: '引用本页' });
  expect(cite.hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '添加原件批注' }));
  fireEvent.click(screen.getByRole('img', { name: 'PDF 第 1 页' }), { clientX: 120, clientY: 200 });
  fireEvent.change(screen.getByRole('textbox', { name: 'PDF 批注内容' }), {
    target: { value: '待保存的说明' }
  });
  expect(screen.getByRole('button', { name: '引用本页' }).hasAttribute('disabled')).toBe(true);
  expect(onReference).not.toHaveBeenCalled();
});

it('frames a PDF source region in page points and keeps it separate from page edits', async () => {
  const onReference = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width: 300, height: 400 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver
        );
      }
      disconnect() {}
      unobserve() {}
    }
  );
  render(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      onRequestAgentEdit={onReference}
    />
  );
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  const page = screen.getByRole('img', { name: 'PDF 第 1 页' }).parentElement!;
  vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    width: 300,
    height: 400,
    right: 300,
    bottom: 400
  } as DOMRect);
  fireEvent.click(screen.getByRole('button', { name: '框选引用区域' }));
  fireEvent.pointerDown(page, { pointerId: 1, clientX: 30, clientY: 40 });
  fireEvent.pointerMove(page, { pointerId: 1, clientX: 90, clientY: 75 });
  fireEvent.pointerUp(page, { pointerId: 1, clientX: 90, clientY: 75 });
  expect(page.querySelector('.office-pdf-selected-region')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '引用选中区域' }));
  expect(onReference).toHaveBeenCalledWith(
    expect.objectContaining({
      documentId: 'pdf',
      version: 2,
      page: 1,
      region: {
        coordinateSpace: 'displayedCropPageTopLeftPt',
        xMinPt: 60,
        yMinPt: 80,
        xMaxPt: 180,
        yMaxPt: 150
      }
    })
  );
  onReference.mockClear();
  fireEvent.click(screen.getByRole('button', { name: '引用 PDF 区域' }));
  expect(onReference).toHaveBeenCalledWith(
    expect.objectContaining({
      documentId: 'pdf',
      version: 2,
      page: 1,
      region: {
        coordinateSpace: 'displayedCropPageTopLeftPt',
        xMinPt: 60,
        yMinPt: 80,
        xMaxPt: 180,
        yMaxPt: 150
      }
    }),
    expect.any(Array)
  );
  fireEvent.click(screen.getByRole('button', { name: 'PDF 下一页' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '交给 AI 修改' })).toBeTruthy());
  expect(screen.queryByRole('button', { name: '选择整页' })).toBeNull();
});

it('annotates the selected PDF region near its source and Escape leaves the note draft intact', async () => {
  const onReference = vi.fn();
  const add = vi.fn((selection, text) => ({
    id: 'note',
    selection,
    text,
    status: 'open' as const,
    createdAt: 't',
    updatedAt: 't'
  }));
  render(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      onAddModificationAnnotation={add}
      onRequestAgentEdit={onReference}
    />
  );
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  expect(screen.queryByRole('toolbar', { name: 'PDF 选区操作' })).toBeNull();
  expect(screen.queryByRole('button', { name: '给 PDF · 第 1 页 添加批注' })).toBeNull();
  expect(screen.getByRole('button', { name: '添加原件批注' }).textContent).toContain('原件批注');
  const page = screen.getByRole('img', { name: 'PDF 第 1 页' }).parentElement!;
  fireEvent.click(screen.getByRole('button', { name: '框选引用区域' }));
  fireEvent.pointerDown(page, { pointerId: 1, clientX: 60, clientY: 80 });
  fireEvent.pointerUp(page, { pointerId: 1, clientX: 180, clientY: 150 });
  const toolbar = screen.getByRole('toolbar', { name: 'PDF 选区操作' });
  expect(page.contains(toolbar)).toBe(true);
  expect(screen.queryByRole('button', { name: '给 PDF · 第 1 页 添加批注' })).toBeNull();
  fireEvent.click(within(toolbar).getByRole('button', { name: '给 PDF · 第 1 页区域 添加批注' }));
  let panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox'), {
    target: { value: '核对框选区域里的数字' }
  });
  fireEvent.keyDown(within(panel).getByRole('textbox'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
  expect(screen.getByRole('toolbar', { name: 'PDF 选区操作' })).toBeTruthy();
  fireEvent.click(within(toolbar).getByRole('button', { name: '给 PDF · 第 1 页区域 添加批注' }));
  panel = await screen.findByRole('region', { name: '文档批注' });
  expect((within(panel).getByRole('textbox') as HTMLTextAreaElement).value).toBe(
    '核对框选区域里的数字'
  );
  fireEvent.click(within(panel).getByRole('button', { name: '添加到对话' }));
  const selection = expect.objectContaining({
    documentId: 'pdf',
    version: 2,
    page: 1,
    region: {
      coordinateSpace: 'displayedCropPageTopLeftPt',
      xMinPt: 60,
      yMinPt: 80,
      xMaxPt: 180,
      yMaxPt: 150
    }
  });
  expect(add).toHaveBeenCalledWith(selection, '核对框选区域里的数字');
  expect(onReference).toHaveBeenCalledWith(selection, [expect.objectContaining({ selection })]);
  fireEvent.keyDown(page, { key: 'Escape' });
  expect(screen.queryByRole('toolbar', { name: 'PDF 选区操作' })).toBeNull();
  expect(screen.getByRole('button', { name: '引用本页' })).toBeTruthy();
});

it('closes region comment overlays when a PDF tab is hidden and restores its local draft on return', async () => {
  const editor = (active: boolean) => (
    <OfficeViewActive.Provider value={active}>
      <OfficeDocumentEditor
        documentId="pdf"
        name="原件.pdf"
        onClose={() => {}}
        onRequestAgentEdit={vi.fn()}
      />
    </OfficeViewActive.Provider>
  );
  const mounted = render(editor(true));
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  const page = screen.getByRole('img', { name: 'PDF 第 1 页' }).parentElement!;
  fireEvent.click(screen.getByRole('button', { name: '框选引用区域' }));
  fireEvent.pointerDown(page, { pointerId: 1, clientX: 60, clientY: 80 });
  fireEvent.pointerUp(page, { pointerId: 1, clientX: 180, clientY: 150 });
  fireEvent.click(screen.getByRole('button', { name: '给 PDF · 第 1 页区域 添加批注' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '返回后继续核对' } });
  mounted.rerender(editor(false));
  await waitFor(() => expect(screen.queryByRole('region', { name: '文档批注' })).toBeNull());
  expect(screen.queryByRole('toolbar', { name: 'PDF 选区操作' })).toBeNull();
  mounted.rerender(editor(true));
  fireEvent.click(screen.getByRole('button', { name: '给 PDF · 第 1 页区域 添加批注' }));
  expect(
    (
      within(await screen.findByRole('region', { name: '文档批注' })).getByRole(
        'textbox'
      ) as HTMLTextAreaElement
    ).value
  ).toBe('返回后继续核对');
});

it('returns to a cited PDF region on another page and restores its exact highlight', async () => {
  const onSelection = vi.fn();
  const props = { documentId: 'pdf', name: '原件.pdf', onClose: () => {}, onSelection };
  const { rerender } = render(<OfficeDocumentEditor {...props} />);
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  const region = {
    coordinateSpace: 'displayedCropPageTopLeftPt' as const,
    xMinPt: 60,
    yMinPt: 80,
    xMaxPt: 180,
    yMaxPt: 150
  };
  rerender(
    <OfficeDocumentEditor
      {...props}
      focusRequest={{
        id: 'citation-page-2',
        selection: {
          documentId: 'pdf',
          version: 2,
          digest: 'pdf-2',
          format: 'pdf',
          name: '原件.pdf',
          label: 'PDF 第 2 页区域',
          page: 2,
          region
        }
      }}
    />
  );
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 2 页' }).getAttribute('aria-busy')).toBe('false')
  );
  const highlight = document.querySelector<HTMLElement>('.office-pdf-selected-region');
  expect(highlight).toBeTruthy();
  expect(highlight?.style.left).toBe('60px');
  expect(highlight?.style.top).toBe('80px');
  expect(highlight?.style.width).toBe('120px');
  expect(highlight?.style.height).toBe('70px');
  expect(onSelection).toHaveBeenCalledWith(expect.objectContaining({ page: 2, region }));
});

it('does not project a historical PDF region onto a newer document version', async () => {
  const props = { documentId: 'pdf', name: '原件.pdf', onClose: () => {} };
  const { rerender } = render(<OfficeDocumentEditor {...props} />);
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  const region = {
    coordinateSpace: 'displayedCropPageTopLeftPt' as const,
    xMinPt: 60,
    yMinPt: 80,
    xMaxPt: 180,
    yMaxPt: 150
  };
  const selection = {
    documentId: 'pdf',
    version: 2,
    digest: 'pdf-2',
    format: 'pdf' as const,
    name: '原件.pdf',
    label: 'PDF 第 2 页区域',
    page: 2,
    region
  };
  rerender(
    <OfficeDocumentEditor {...props} focusRequest={{ id: 'current-citation', selection }} />
  );
  await waitFor(() => expect(document.querySelector('.office-pdf-selected-region')).toBeTruthy());
  rerender(
    <OfficeDocumentEditor
      {...props}
      focusRequest={{
        id: 'historical-citation',
        selection: { ...selection, version: 1, digest: 'pdf-1', page: 1 }
      }}
    />
  );
  await waitFor(() => expect(document.querySelector('.office-pdf-selected-region')).toBeNull());
  expect(screen.getByText(/引用来自 v1，当前文档为 v2/)).toBeTruthy();
  expect(screen.getByRole('img', { name: 'PDF 第 2 页' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '比较保存记录' }));
  expect(await screen.findByRole('region', { name: '文档保存记录对比' })).toBeTruthy();
});

it('rejects a citation whose digest differs even when its version number matches', async () => {
  const { rerender } = render(
    <OfficeDocumentEditor documentId="pdf" name="原件.pdf" onClose={() => {}} />
  );
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  rerender(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      focusRequest={{
        id: 'wrong-digest',
        selection: {
          documentId: 'pdf',
          version: 2,
          digest: 'another-content',
          format: 'pdf',
          name: '原件.pdf',
          label: 'PDF 第 2 页区域',
          page: 2,
          region: {
            coordinateSpace: 'displayedCropPageTopLeftPt',
            xMinPt: 60,
            yMinPt: 80,
            xMaxPt: 180,
            yMaxPt: 150
          }
        }
      }}
    />
  );
  expect(await screen.findByText(/内容摘要不一致，未定位原位置/)).toBeTruthy();
  expect(screen.getByRole('img', { name: 'PDF 第 1 页' })).toBeTruthy();
  expect(document.querySelector('.office-pdf-selected-region')).toBeNull();
});

it.each([
  ['version', { version: 3 }],
  ['documentId', { documentId: 'other-pdf' }],
  ['digest', { digest: 'pdf-other-digest' }]
] as const)(
  'rejects a stale preview response with mismatched %s before loading it in the renderer',
  async (_field, override) => {
    vi.mocked(invokeOffice).mockImplementation(async (operation) =>
      operation === 'render'
        ? { ...documentView, ...override, result: { pdfBase64: btoa('%PDF-other-version') } }
        : documentView
    );
    render(<OfficeDocumentEditor documentId="pdf" name="原件.pdf" onClose={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toContain('新版本');
    expect(pdfEngine.getDocument).not.toHaveBeenCalled();
  }
);

it('retains compatibility with inline PDF data during a rolling deployment', async () => {
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render'
      ? { ...documentView, result: { pdfBase64: btoa('%PDF-legacy-bytes') } }
      : documentView
  );
  await openPDF();
  expect(new TextDecoder().decode(pdfEngine.getDocument.mock.calls[0][0].data)).toBe(
    '%PDF-legacy-bytes'
  );
});

it('omits unsupported PDF mutations for signed originals while retaining page preview', async () => {
  documentView.result!.inspect!.editable = false;
  documentView.result!.inspect!.readOnlyReason = '已签名 PDF 仅预览';
  await openPDF();
  for (const name of ['添加原件批注', '旋转页面', '删除页面'])
    expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.getByText('已签名 PDF 仅预览')).toBeTruthy();
});

it('locates a cited native PDF note across pages and selects it again on repeated navigation', async () => {
  documentView.result!.inspect!.pages![1]!.annotations = [
    {
      annotationId: 'note-2',
      objectNumber: 12,
      type: 'Text',
      text: '核对第二页金额',
      rect: [60, 100, 82, 122],
      editable: true
    }
  ];
  const props = { documentId: 'pdf', name: '原件.pdf', onClose: () => {} };
  const mounted = render(<OfficeDocumentEditor {...props} />);
  await screen.findByRole('img', { name: 'PDF 第 1 页' });
  const selection = {
    documentId: 'pdf',
    version: 2,
    digest: 'pdf-2',
    format: 'pdf' as const,
    name: '原件.pdf',
    label: '第 2 页批注 · 核对第二页金额',
    page: 2,
    annotationId: 'note-2'
  };
  for (const id of ['first', 'again']) {
    mounted.rerender(<OfficeDocumentEditor {...props} focusRequest={{ id, selection }} />);
    const marker = await screen.findByRole('button', { name: '批注：核对第二页金额' });
    await waitFor(() => expect(marker.getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(document.activeElement).toBe(marker));
    expect(screen.getByRole('button', { name: '删除此批注' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'PDF 上一页' }));
    await screen.findByRole('img', { name: 'PDF 第 1 页' });
  }
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('holds one file loading indicator through initial PDF paint and releases it on failure', async () => {
  let fail!: (reason: Error) => void;
  const rendering = new Promise<void>((_, reject) => {
    fail = reject;
  });
  pdfEngine.render.mockReturnValueOnce({ promise: rendering, cancel: vi.fn() });
  render(
    <ContentLoadingBoundary>
      <OfficeDocumentEditor documentId="pdf" name="原件.pdf" onClose={() => {}} />
    </ContentLoadingBoundary>
  );
  const opening = screen.getByRole('status', { name: '加载中' });
  await waitFor(() => expect(pdfEngine.render).toHaveBeenCalled());
  expect(screen.getByRole('status', { name: '加载中' })).toBe(opening);
  fail(new Error('绘制失败'));
  expect(await screen.findByRole('button', { name: '重试 PDF 预览' })).toBeTruthy();
  expect(screen.queryByRole('status', { name: '加载中' })).toBeNull();
});

it('keeps PDF selection and annotation controls in place during page rendering', async () => {
  render(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      onRequestAgentEdit={vi.fn()}
    />
  );
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  let finish: () => void = () => {};
  const rendering = new Promise<void>((resolve) => {
    finish = resolve;
  });
  pdfEngine.render.mockReturnValueOnce({ promise: rendering, cancel: vi.fn() });
  fireEvent.click(screen.getByRole('button', { name: 'PDF 下一页' }));
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 2 页' }).getAttribute('aria-busy')).toBe('true')
  );
  expect(screen.getByRole('button', { name: '框选引用区域' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: '添加原件批注' }).hasAttribute('disabled')).toBe(true);
  finish();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '添加原件批注' }).hasAttribute('disabled')).toBe(
      false
    )
  );
});

it('focuses a PDF review row on its original native annotation and repeats after manual paging', async () => {
  documentView.result!.inspect!.pages![1]!.annotations = [
    {
      annotationId: 'review-note',
      objectNumber: 12,
      type: 'Text',
      text: '核对第二页金额',
      rect: [60, 100, 82, 122],
      editable: true
    }
  ];
  const candidate = structuredClone(documentView.result!.inspect!);
  candidate.pages![1]!.annotations[0]!.text = '核对第二页金额来源';
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'pdf-review',
      baseVersion: 2,
      proposalDigest: 'review-digest',
      status: 'pending',
      candidate
    }
  ]);
  let actions: import('./OfficeDocumentEditor').OfficeProposalReviewActions | undefined;
  render(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      registerProposalReviewActions={(next) => {
        actions = next;
      }}
    />
  );
  await screen.findByRole('img', { name: 'PDF 第 1 页' });
  await waitFor(() => expect(actions).toBeDefined());
  for (let i = 0; i < 2; i++) {
    await act(async () => actions!.navigate('pdf-review', 'pdf-note:2:review-note'));
    const marker = await screen.findByRole('button', { name: '批注：核对第二页金额' });
    await waitFor(() => expect(marker.getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(document.activeElement).toBe(marker));
    fireEvent.click(screen.getByRole('button', { name: 'PDF 上一页' }));
    await screen.findByRole('img', { name: 'PDF 第 1 页' });
  }
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('references and annotates the exact selected PDF characters without granting page edits', async () => {
  const onReference = vi.fn();
  const add = vi.fn((selection, text) => ({
    id: 'note',
    selection,
    text,
    status: 'open' as const,
    createdAt: 't',
    updatedAt: 't'
  }));
  render(
    <OfficeDocumentEditor
      documentId="pdf"
      name="原件.pdf"
      onClose={() => {}}
      onRequestAgentEdit={onReference}
      onAddModificationAnnotation={add}
    />
  );
  const layer = await screen.findByRole('region', { name: 'PDF 第 1 页文字，可选择复制' });
  await waitFor(() => expect(layer.querySelector('span')).toBeTruthy());
  expect(screen.queryByRole('toolbar', { name: 'PDF 选区操作' })).toBeNull();
  fireEvent.pointerDown(layer);
  const range = document.createRange();
  range.setStart(layer.querySelector('span')!.firstChild!, 2);
  range.setEnd(layer.querySelector('span')!.firstChild!, 5);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.pointerUp(layer);
  const toolbar = screen.getByRole('toolbar', { name: 'PDF 选区操作' });
  fireEvent.click(within(toolbar).getByRole('button', { name: '引用选中文字' }));
  const target = expect.objectContaining({
    documentId: 'pdf',
    version: 2,
    page: 1,
    startCharacter: 2,
    endCharacter: 5
  });
  expect(onReference).toHaveBeenCalledWith(target);
  expect(onReference.mock.calls[0][0].region).toBeUndefined();
  expect(onReference.mock.calls[0][0].annotationId).toBeUndefined();
  expect(screen.getByRole('button', { name: '引用 PDF 文字' })).toBeTruthy();
  fireEvent.click(within(toolbar).getByRole('button', { name: /添加批注/ }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '解释这几个字' } });
  fireEvent.click(within(panel).getByRole('button', { name: '添加到对话' }));
  expect(add).toHaveBeenCalledWith(target, '解释这几个字');
  fireEvent.click(screen.getByRole('button', { name: '取消 PDF 文字选择' }));
  expect(screen.queryByRole('toolbar', { name: 'PDF 选区操作' })).toBeNull();
  expect(window.getSelection()!.toString()).toBe('');
});

it('restores cited PDF text after changing pages and clears the range on manual navigation', async () => {
  const props = {
    documentId: 'pdf',
    name: '原件.pdf',
    onClose: () => {},
    onRequestAgentEdit: vi.fn()
  };
  const mounted = render(<OfficeDocumentEditor {...props} />);
  await screen.findByText('原件第 1 页文字');
  mounted.rerender(
    <OfficeDocumentEditor
      {...props}
      focusRequest={{
        id: 'text-page-two',
        selection: {
          documentId: 'pdf',
          version: 2,
          digest: 'pdf-2',
          format: 'pdf',
          name: '原件.pdf',
          page: 2,
          startCharacter: 2,
          endCharacter: 5,
          label: '页二文字'
        }
      }}
    />
  );
  await waitFor(() => expect(window.getSelection()!.toString()).toBe('第 2'));
  fireEvent.click(screen.getByRole('button', { name: '引用选中文字' }));
  expect(props.onRequestAgentEdit).toHaveBeenCalledWith(
    expect.objectContaining({ page: 2, startCharacter: 2, endCharacter: 5 })
  );
  fireEvent.click(screen.getByRole('button', { name: 'PDF 上一页' }));
  await screen.findByText('原件第 1 页文字');
  expect(screen.queryByRole('button', { name: '引用选中文字' })).toBeNull();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it('renders the pinned inspected revision when the server head has advanced', async () => {
  const headView: OfficeDocument = { ...documentView, version: 3, digest: 'pdf-3' };
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'render') {
      const pinned = input.targetVersion === 2 ? documentView : headView;
      return {
        ...pinned,
        result: { pdfBytes: new TextEncoder().encode(`%PDF-v${pinned.version}`) }
      };
    }
    return documentView;
  });
  await openPDF();
  expect(invokeOffice).toHaveBeenCalledWith(
    'render',
    { documentId: 'pdf', targetVersion: 2 },
    undefined,
    expect.any(AbortSignal)
  );
  expect(new TextDecoder().decode(pdfEngine.getDocument.mock.calls[0][0].data)).toBe('%PDF-v2');
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['resolve', 'reject'] as const)(
  'keeps the newer v3 PDF active when an aborted v2 render settles late (%s)',
  async (outcome) => {
    const v2Render = createDeferred<OfficeDocument>();
    let v2Signal: AbortSignal | undefined;
    const v3View: OfficeDocument = { ...documentView, version: 3, digest: 'pdf-3' };
    let currentInspect = documentView;
    vi.mocked(invokeOffice).mockImplementation(async (operation, input, _key, signal) => {
      if (operation === 'inspect') return currentInspect;
      if (operation === 'render' && input.targetVersion === 2) {
        v2Signal = signal;
        return v2Render.promise;
      }
      return { ...v3View, result: { pdfBytes: new TextEncoder().encode('%PDF-v3') } };
    });

    render(<OfficeDocumentEditor documentId="pdf" name="原件.pdf" onClose={() => {}} />);
    await waitFor(() => expect(v2Signal).toBeDefined());
    expect(v2Signal?.aborted).toBe(false);

    currentInspect = v3View;
    fireEvent.click(screen.getByRole('button', { name: '刷新文档' }));
    await waitFor(() => expect(v2Signal?.aborted).toBe(true));
    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe(
        'false'
      )
    );
    expect(pdfEngine.getDocument).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode(pdfEngine.getDocument.mock.calls[0][0].data)).toBe('%PDF-v3');

    await act(async () => {
      if (outcome === 'resolve') {
        v2Render.resolve({
          ...documentView,
          result: { pdfBytes: new TextEncoder().encode('%PDF-v2-late') }
        });
      } else {
        v2Render.reject(new Error('late v2 failure'));
      }
      await Promise.resolve();
    });

    expect(pdfEngine.getDocument).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' })).toBeTruthy();
  }
);

it('aborts pending render requests on unmount and destroys PDF.js loading tasks on document switch', async () => {
  const firstRender = createDeferred<OfficeDocument>();
  let firstSignal: AbortSignal | undefined;
  vi.mocked(invokeOffice).mockImplementation(async (operation, input, _key, signal) => {
    if (operation === 'render') {
      firstSignal = signal;
      return firstRender.promise;
    }
    return { ...documentView, documentId: String(input.documentId ?? 'pdf') };
  });

  const firstMount = render(
    <OfficeDocumentEditor documentId="pdf" name="原件.pdf" onClose={() => {}} />
  );
  await waitFor(() => expect(firstSignal).toBeDefined());
  firstMount.unmount();
  expect(firstSignal?.aborted).toBe(true);
  await act(async () => {
    firstRender.reject(new Error('aborted request'));
    await Promise.resolve();
  });
  expect(pdfEngine.getDocument).not.toHaveBeenCalled();

  const loadingTask =
    createDeferred<Awaited<ReturnType<typeof pdfEngine.getDocument>>['promise']>();
  let switchedSignal: AbortSignal | undefined;
  vi.mocked(invokeOffice).mockImplementation(async (operation, input, _key, signal) => {
    if (operation === 'render' && input.documentId === 'pdf-a') {
      switchedSignal = signal;
      return {
        ...documentView,
        documentId: 'pdf-a',
        result: { pdfBytes: new TextEncoder().encode('%PDF-a') }
      };
    }
    if (operation === 'render') {
      return {
        ...documentView,
        documentId: 'pdf-b',
        result: { pdfBytes: new TextEncoder().encode('%PDF-b') }
      };
    }
    return { ...documentView, documentId: String(input.documentId) };
  });
  const defaultGetDocument = pdfEngine.getDocument.getMockImplementation()!;
  pdfEngine.getDocument.mockImplementationOnce(() => ({
    destroy: pdfEngine.destroy,
    promise: loadingTask.promise
  }));

  const { rerender } = render(
    <OfficeDocumentEditor documentId="pdf-a" name="原件A.pdf" onClose={() => {}} />
  );
  await waitFor(() => expect(pdfEngine.getDocument).toHaveBeenCalledTimes(1));

  pdfEngine.getDocument.mockImplementation(defaultGetDocument);
  rerender(<OfficeDocumentEditor documentId="pdf-b" name="原件B.pdf" onClose={() => {}} />);
  await waitFor(() => expect(switchedSignal?.aborted).toBe(true));
  expect(pdfEngine.destroy).toHaveBeenCalledTimes(1);

  await act(async () => {
    loadingTask.reject(new Error('loading destroyed'));
    await Promise.resolve();
  });
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'PDF 第 1 页' }).getAttribute('aria-busy')).toBe('false')
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(new TextDecoder().decode(pdfEngine.getDocument.mock.calls[1][0].data)).toBe('%PDF-b');
});

it('navigates on padded PDF page submissions and resets invalid drafts on blur', async () => {
  await openPDF();
  const footer = screen.getByRole('toolbar', { name: 'PDF 阅读导航' });
  const address = within(footer).getByRole('textbox', { name: 'PDF 页码' }) as HTMLInputElement;

  fireEvent.change(address, { target: { value: ' 02 ' } });
  fireEvent.submit(address.closest('form')!);
  await screen.findByRole('region', { name: 'PDF 第 2 页文字，可选择复制' });
  expect(address.value).toBe('2');

  for (const invalid of ['99', 'abc']) {
    fireEvent.change(address, { target: { value: invalid } });
    expect(address.value).toBe(invalid);
    fireEvent.blur(address);
    expect(address.value).toBe('2');
  }
  expect(screen.getByRole('region', { name: 'PDF 第 2 页文字，可选择复制' })).toBeTruthy();
});

it('skips redundant onPageChange calls on same-page submit and resets invalid drafts on blur', () => {
  const onPageChange = vi.fn();
  const mounted = render(<OfficePdfReadingBar page={1} count={3} onPageChange={onPageChange} />);
  const address = screen.getByRole('textbox', { name: 'PDF 页码' }) as HTMLInputElement;

  fireEvent.change(address, { target: { value: ' 02 ' } });
  fireEvent.submit(address.closest('form')!);
  expect(address.value).toBe('2');
  expect(onPageChange).toHaveBeenCalledTimes(1);
  expect(onPageChange).toHaveBeenCalledWith(2);

  onPageChange.mockClear();
  mounted.rerender(<OfficePdfReadingBar page={2} count={3} onPageChange={onPageChange} />);
  fireEvent.change(address, { target: { value: '02' } });
  fireEvent.submit(address.closest('form')!);
  expect(address.value).toBe('2');
  expect(onPageChange).not.toHaveBeenCalled();

  for (const invalid of ['99', 'abc']) {
    fireEvent.change(address, { target: { value: invalid } });
    fireEvent.blur(address);
    expect(address.value).toBe('2');
    expect(onPageChange).not.toHaveBeenCalled();
  }
});

it('jumps to an outline destination from the reading bar and marks the current entry', async () => {
  const onPageChange = vi.fn();
  render(
    <OfficePdfReadingBar
      page={1}
      count={3}
      outline={[
        { title: 'Chapter 1', page: 1, level: 0 },
        { title: 'Section 1.1', page: 2, level: 1 },
        { title: 'Chapter 2', page: 3, level: 0 }
      ]}
      onPageChange={onPageChange}
    />
  );
  const trigger = screen.getByRole('button', { name: '目录' });
  expect(trigger.hasAttribute('disabled')).toBe(false);
  fireEvent.click(trigger);
  const nav = await screen.findByRole('navigation', { name: 'PDF 目录' });
  const entries = within(nav).getAllByRole('button');
  expect(entries).toHaveLength(3);
  expect(entries[0]!.getAttribute('aria-current')).toBe('page');
  expect(entries[1]!.getAttribute('aria-current')).toBeNull();
  fireEvent.click(entries.find((entry) => entry.textContent?.startsWith('Chapter 2'))!);
  expect(onPageChange).toHaveBeenCalledWith(3);
});

it('scrolls the current chapter into view when the outline opens on a long document', async () => {
  const reveal = vi.fn();
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = reveal;
  try {
    render(
      <OfficePdfReadingBar
        page={12}
        count={20}
        outline={Array.from({ length: 20 }, (_, index) => ({
          title: `Chapter ${index + 1}`,
          page: index + 1,
          level: 0
        }))}
        onPageChange={() => {}}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '目录' }));
    const nav = await screen.findByRole('navigation', { name: 'PDF 目录' });
    await waitFor(() => expect(reveal).toHaveBeenCalled());
    const current = within(nav)
      .getAllByRole('button')
      .find((entry) => entry.getAttribute('aria-current') === 'page');
    expect(reveal.mock.contexts[0]).toBe(current);
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});
