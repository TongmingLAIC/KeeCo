import { useEffect, useState } from 'react';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import { restoreWordRange } from './OfficeWordText';
import { SessionTabs } from '../../../../../../src/client/app/session/SessionTabs';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { EditorDraftScope } from '@keeco/shared/pluginUI/editorDraftStorage';
import { OfficePreviewDock, OfficePreviewProvider, useOfficePreview } from './OfficePreview';

vi.mock('@keeco/plugins/documents/client/api/office', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/plugins/documents/client/api/office')>()),
  invokeOffice: vi.fn(),
  listOfficeProposals: vi.fn(async () => []),
  fetchOfficeCapabilities: vi.fn(async () => ({}))
}));

const file = { documentId: 'word', name: '阅读.docx' };
function Workspace() {
  const office = useOfficePreview();
  const [active, setActive] = useState<string | null>('document:word');
  useEffect(() => {
    void office.openOfficePreview(file);
  }, []);
  return (
    <>
      <button onClick={() => setActive('document:word')}>恢复工作区</button>
      <SessionTabs
        tabs={[{ key: 'document:word', kind: 'document', title: file.name, file }]}
        active={active}
        full={false}
        onSelect={setActive}
        onClose={() => {}}
        onHide={() => setActive(null)}
        onNew={() => setActive('start')}
        documentTabKey="document:word"
        documentPane={<OfficePreviewDock files={[file]} />}
        renderTab={() => <p>打开文档</p>}
      />
    </>
  );
}

// The Word editor chunk loads lazily; the default 1s async wait loses that race on cold runs.
configure({ asyncUtilTimeout: 10_000 });

beforeEach(() => {
  localStorage.clear();
  vi.mocked(invokeOffice).mockResolvedValue({
    documentId: file.documentId,
    version: 1,
    digest: 'base',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [{ blockId: 'p1', type: 'paragraph', text: '前文重点后文', editable: true }]
      }
    }
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.closest('[hidden]') ? 0 : 1000;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return this.closest('[hidden]') ? 0 : 600;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('keeps keyboard focus on the tab while restoring its reading position', async () => {
  const mounted = render(
    <App>
      <OfficePreviewProvider>
        <Workspace />
      </OfficePreviewProvider>
    </App>
  );
  const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  editor.focus();
  restoreWordRange(editor, { start: 2, count: 2 });
  fireEvent.mouseUp(editor);
  const pages = mounted.container.querySelector<HTMLElement>('.office-word-pages')!;
  pages.scrollTop = 680;
  fireEvent.scroll(pages);
  // The start guide is a function state opened by the strip's "+" button, not a tab.
  fireEvent.click(screen.getByRole('button', { name: '新建标签页' }));
  expect(screen.queryByRole('textbox', { name: '编辑第 1 段' })).toBeNull();
  const tab = screen.getByRole('tab', { name: file.name });
  tab.focus();
  fireEvent.keyDown(tab, { key: 'ArrowLeft' });
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: file.name }))
  );
  expect(pages.scrollTop).toBe(680);
});

it.each(['新建标签页', '收起标签页'])(
  'retains the document reading state and draft when leaving through %s',
  async (exit) => {
    const mounted = render(
      <App>
        <EditorDraftScope.Provider value={`retention:${exit}`}>
          <OfficePreviewProvider>
            <Workspace />
          </OfficePreviewProvider>
        </EditorDraftScope.Provider>
      </App>
    );
    const editor = await screen.findByRole('textbox', { name: '编辑第 1 段' });
    fireEvent.click(screen.getByRole('checkbox', { name: '自动保存' }));
    editor.focus();
    editor.textContent = '前文草稿后文';
    restoreWordRange(editor, { start: 4, count: 0 });
    fireEvent.input(editor);
    fireEvent.click(screen.getByRole('button', { name: '工具栏切换' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '专业工具栏' }));
    fireEvent.click(screen.getByLabelText('加粗', { selector: 'button' }));
    const pages = mounted.container.querySelector<HTMLElement>('.office-word-pages')!;
    pages.scrollTop = 680;
    pages.scrollLeft = 12;
    fireEvent.scroll(pages);
    fireEvent.click(screen.getByRole('button', { name: exit }));
    expect(screen.queryByRole('textbox', { name: '编辑第 1 段' })).toBeNull();
    expect(editor.isConnected).toBe(true);
    // Browsers can report zero positions when a retained viewport loses its layout.
    pages.scrollTop = 0;
    pages.scrollLeft = 0;
    fireEvent.scroll(pages);
    fireEvent.click(screen.getByRole('button', { name: '恢复工作区' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '编辑第 1 段' })).toBe(editor));
    expect(editor.textContent).toBe('前文草稿后文');
    expect(pages.scrollTop).toBe(680);
    expect(pages.scrollLeft).toBe(12);
    expect(screen.getByLabelText('加粗', { selector: 'button' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
  },
  30_000
);
