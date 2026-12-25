import { App } from '@keeco/components/basic';
import { OfficeDocumentEditor } from './OfficeDocumentEditor';
import {
  OfficeReferenceSettingsProvider,
  useOfficeReferencePreview,
  useOfficeReferenceSettings
} from './OfficeReferenceSettings';
import type { OfficeSelection } from '@keeco/shared/api/types/office';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
  configure
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FileEditingProvider } from '@keeco/components/advanced/FileEditingState';
import { ApiError } from '@keeco/shared/api/errors';
import type { EditorScopeContinuation } from '@keeco/shared/pluginUI/editorDraftStorage';
import { EditorDraftScope } from '@keeco/shared/pluginUI/editorDraftStorage';
import {
  downloadOfficeAttachment,
  invokeOffice,
  prepareOfficeAnnotation
} from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import {
  OfficeConversationReview,
  OfficePreviewDock,
  OfficePreviewProvider,
  OfficePreviewSurface,
  useOfficeProposalReviewIndex,
  useOfficePreview
} from './OfficePreview';

// Opening a document mounts a lazily loaded editor chunk; the 1s default wait loses that race.
configure({ asyncUtilTimeout: 10_000 });

vi.mock('@keeco/plugins/documents/client/api/office', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/plugins/documents/client/api/office')>()),
  invokeOffice: vi.fn(),
  prepareOfficeAnnotation: vi.fn(),
  listOfficeProposals: vi.fn(),
  downloadOfficeAttachment: vi.fn()
}));
vi.mock('./OfficeCodeEditor', async () => {
  const { createElement, useEffect, useRef } = await import('react');
  return {
    OfficeCodeEditor: ({
      value,
      readOnly,
      focusRange,
      onChange,
      onSelection
    }: {
      value: string;
      readOnly: boolean;
      focusRange?: { start: number; end: number; sequence: number };
      onChange: (value: string) => void;
      onSelection: (start: number, end: number) => void;
    }) => {
      const ref = useRef<HTMLTextAreaElement>(null);
      useEffect(() => {
        if (focusRange) ref.current?.setSelectionRange(focusRange.start, focusRange.end);
      }, [focusRange]);
      return createElement('textarea', {
        ref,
        'aria-label': '编辑文档原文',
        value,
        readOnly,
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) =>
          onChange(event.currentTarget.value),
        onSelect: (event: React.SyntheticEvent<HTMLTextAreaElement>) =>
          onSelection(event.currentTarget.selectionStart, event.currentTarget.selectionEnd)
      });
    }
  };
});

vi.mock('@keeco/shared/api/agentAttachments', () => ({ downloadAgentAttachment: vi.fn() }));

import { SessionTabs } from '../../../../../../src/client/app/session/SessionTabs';

import { listOfficeProposals } from '@keeco/plugins/documents/client/api/office';

const deck: OfficeDocument = {
  documentId: 'deck',
  version: 2,
  digest: 'sha256:deck',
  result: {
    inspect: {
      slides: ['封面', '交接流程'].map((text, index) => ({
        slideId: `slide-${index + 1}`,
        elements: [
          {
            elementId: `title-${index}`,
            name: 'Title',
            kind: 'shape',
            capability: 'editableVerified',
            transformEditable: true,
            xEmu: 914400,
            yEmu: 514350,
            cxEmu: 4572000,
            cyEmu: 1028700,
            text,
            paragraphs: []
          }
        ]
      }))
    }
  }
};
const rendered = (title = 'page'): OfficeDocument => ({
  ...deck,
  result: { svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${title}</text></svg>` }
});

beforeEach(() => {
  vi.clearAllMocks();
  let annotationSequence = 0;
  vi.mocked(prepareOfficeAnnotation).mockImplementation(async (selection, text, selections) => ({
    id: `server-annotation-${++annotationSequence}`,
    selection,
    ...(selections ? { selections } : {}),
    text,
    status: 'open',
    createdAt: '2026-10-16T00:00:00.000Z',
    updatedAt: '2026-10-16T00:00:00.000Z'
  }));
  window.localStorage.clear();
  vi.spyOn(window, 'open').mockImplementation(() => null);
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render'
      ? rendered()
      : operation === 'export'
        ? { ...deck, attachmentId: 'current-export', name: '交接培训.pptx' }
        : deck
  );
  vi.mocked(listOfficeProposals).mockResolvedValue([]);
  vi.mocked(downloadOfficeAttachment).mockResolvedValue(undefined);
});
afterEach(cleanup);

it('reports every accepted open so existing document tabs can be selected again', async () => {
  const { result } = renderHook(() => useOfficePreview(), { wrapper: OfficePreviewProvider });
  let accepted: boolean | undefined;
  await act(async () => {
    accepted = await result.current.openOfficePreview({
      documentId: 'tab-document',
      name: '方案.docx'
    });
  });
  expect(accepted).toBe(true);
  expect(result.current.officeOpenRevision).toBe(1);
  act(() => {
    result.current.openOfficePreview({ documentId: 'tab-document', name: '方案.docx' });
  });
  expect(result.current.officeOpenRevision).toBe(2);
  expect(result.current.officeFile?.documentId).toBe('tab-document');
});

it('keeps slide layout and insertion controls in the bottom status row when navigating', async () => {
  const presentation: OfficeDocument = {
    ...deck,
    result: {
      ...deck.result,
      inspect: { ...deck.result?.inspect, layouts: ['cover', 'bullets', 'comparison'] }
    }
  };
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render' ? rendered() : presentation
  );
  const { container } = render(
    <OfficePreviewSurface attachmentId="file" name="交接培训.pptx" onClose={() => {}} />
  );
  await screen.findByRole('img', { name: '第 1 页：封面' });
  const row = container.querySelector<HTMLElement>('.office-document-statusbar-row')!;
  expect(within(row).getByRole('combobox', { name: '本页版式' })).toBeTruthy();
  expect(within(row).getByRole('combobox', { name: '新建幻灯片版式' })).toBeTruthy();
  expect(container.querySelector('.office-ppt-editor .office-ppt-page-actions')).toBeNull();
  const left = row.querySelector<HTMLElement>('.office-document-statusbar-left')!;
  expect(row.firstElementChild).toBe(left);
  expect(within(left).getByRole('combobox', { name: '本页版式' })).toBeTruthy();
  expect(within(left).getByRole('combobox', { name: '新建幻灯片版式' })).toBeTruthy();
  fireEvent.click(within(left).getByRole('button', { name: '收起缩略图' }));
  expect(within(left).getByRole('button', { name: '展开缩略图' })).toBeTruthy();
  expect(within(left).queryByRole('button', { name: '下一页幻灯片' })).toBeNull();
  expect(within(left).queryByRole('button', { name: '保存' })).toBeNull();
  expect(within(left).queryByRole('combobox', { name: '文档缩放' })).toBeNull();

  fireEvent.click(within(row).getByRole('button', { name: '下一页幻灯片' }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  fireEvent.mouseDown(within(row).getByRole('combobox', { name: '本页版式' }));
  fireEvent.click(screen.getByText('对比'));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [{ type: 'setSlideLayout', slideId: 'slide-2', layout: 'comparison' }]
      }),
      expect.any(String)
    )
  );
});

it('keeps the editing slide after presenting from the beginning', async () => {
  await import('./OfficePptEditor');
  await act(async () => {
    render(<OfficePreviewSurface attachmentId="file" name="交接培训.pptx" onClose={() => {}} />);
  });
  await screen.findByRole('img', { name: '第 1 页：封面' });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '下一页幻灯片' })));
  expect(screen.getByRole('img', { name: '第 2 页：交接流程' })).toBeTruthy();

  fireEvent.click(screen.getByRole('tab', { name: '放映' }));
  fireEvent.click(screen.getByRole('button', { name: '从头演示' }));
  const slideshow = await screen.findByRole('dialog', { name: '幻灯片放映' });
  await within(slideshow).findByAltText('放映第 1 页');
  fireEvent.keyDown(slideshow, { key: 'Escape' });

  const filmstrip = screen.getByRole('navigation', { name: '幻灯片缩略图' });
  expect(
    within(filmstrip).getByRole('button', { current: 'page' }).getAttribute('aria-label')
  ).toBe('第 2 页：交接流程');
  expect(screen.getByRole('img', { name: '第 2 页：交接流程' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '从当前页演示' }));
  await screen.findByAltText('放映第 2 页');
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('retains real bottom thumbnails and exports the current version instead of downloading a stale original', async () => {
  const close = vi.fn();
  render(<OfficePreviewSurface attachmentId="file" name="交接培训.pptx" onClose={close} />);
  await screen.findByRole('img', { name: '第 1 页：封面' });
  expect(screen.getByRole('region', { name: '文档预览：交接培训.pptx' })).toBeTruthy();
  expect(document.querySelector('.office-preview-footer')).toBeNull();
  expect(screen.queryByText(/原生结构预览/)).toBeNull();
  expect(screen.getByRole('button', { name: '上一页幻灯片' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: '下一页幻灯片' })).toBeTruthy();
  expect(screen.queryByRole('combobox', { name: '调整预览缩放' })).toBeNull();
  expect(screen.queryByRole('button', { name: '打开方式' })).toBeNull();
  const filmstrip = screen.getByRole('navigation', { name: '幻灯片缩略图' });
  expect(within(filmstrip).getAllByRole('button')).toHaveLength(2);
  expect(
    within(filmstrip).getByRole('button', { name: '第 1 页：封面' }).getAttribute('aria-current')
  ).toBe('page');
  fireEvent.click(within(filmstrip).getByRole('button', { name: '第 2 页：交接流程' }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  expect(invokeOffice).toHaveBeenCalledWith('render', { documentId: 'deck', slideId: 'slide-2' });
  expect(
    within(filmstrip)
      .getByRole('button', { name: '第 2 页：交接流程' })
      .getAttribute('aria-current')
  ).toBe('page');
  await waitFor(() => expect(filmstrip.querySelectorAll('img')).toHaveLength(2));
  expect(
    vi.mocked(invokeOffice).mock.calls.filter(([operation]) => operation === 'render')
  ).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: '下载 交接培训.pptx' }));
  const exportDialog = await screen.findByRole('dialog', { name: '导出文档' });
  expect(downloadOfficeAttachment).not.toHaveBeenCalled();
  fireEvent.click(within(exportDialog).getByRole('button', { name: /下\s*载/ }));
  await waitFor(() =>
    expect(downloadOfficeAttachment).toHaveBeenCalledWith('current-export', '交接培训.pptx')
  );
  fireEvent.click(screen.getByRole('button', { name: '关闭文档预览' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
});

it('inserts a blank slide after the right-clicked thumbnail', async () => {
  render(<OfficePreviewSurface attachmentId="file" name="交接培训.pptx" onClose={() => {}} />);
  const strip = await screen.findByRole('navigation', { name: '幻灯片缩略图' });
  fireEvent.contextMenu(within(strip).getByRole('button', { name: '第 2 页：交接流程' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '在此页后插入新页' }));

  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        commands: [
          { type: 'insertSlide', afterSlideId: 'slide-2', clientRef: expect.any(String), title: '' }
        ]
      }),
      expect.any(String)
    )
  );
});

it('restores the current PPT page and object for its task after remount, keeping another task independent', async () => {
  const mount = (scope: string) =>
    render(
      <EditorDraftScope.Provider value={scope}>
        <OfficePreviewSurface documentId="deck" name="deck.pptx" onClose={() => {}} />
      </EditorDraftScope.Provider>
    );
  let mounted = mount('deck:a');
  await screen.findByRole('img', { name: '第 1 页：封面' });
  fireEvent.click(screen.getByRole('button', { name: '第 2 页：交接流程' }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  fireEvent.click(screen.getByRole('button', { name: '选择 Title' }));
  expect(screen.getByRole('button', { name: '选择 Title' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  mounted.unmount();
  mounted = mount('deck:b');
  await screen.findByRole('img', { name: '第 1 页：封面' });
  expect(screen.getByRole('button', { name: '选择 Title' }).getAttribute('aria-pressed')).toBe(
    'false'
  );
  mounted.unmount();
  mount('deck:a');
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '选择 Title' }).getAttribute('aria-pressed')).toBe(
      'true'
    )
  );
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('starts an AI edit from the selected document context menu without a second prompt', async () => {
  function Launcher() {
    const { openOfficePreview, officeAgentRequest } = useOfficePreview();
    return (
      <>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <output data-testid="office-reference">
          {officeAgentRequest?.selection.label ?? '未引用'}
        </output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );

  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  expect(screen.queryByRole('textbox', { name: '让智能体修改选中内容' })).toBeNull();
  expect(screen.queryByRole('button', { name: /引用.*对话/ })).toBeNull();
  fireEvent.contextMenu(screen.getByLabelText('文档预览'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '使用 AI 修改' }));
  await waitFor(() =>
    expect(screen.getByTestId('office-reference').textContent).toBe('第 1 页：封面')
  );
});

it('hands a Markdown text selection to the same collaboration request as a bounded source grant', async () => {
  const source: OfficeDocument = {
    documentId: 'source-doc',
    version: 3,
    digest: 'a'.repeat(64),
    format: 'markdown',
    name: 'notes.md',
    result: {
      inspect: {
        kind: 'markdown',
        encoding: 'utf-8',
        text: 'one\r\ntwo',
        startCharacter: 0,
        nextCharacter: 8,
        characterCount: 8,
        lineCount: 2,
        partial: false
      }
    }
  };
  vi.mocked(invokeOffice).mockResolvedValue(source);
  function Launcher() {
    const { openOfficePreview, officeAgentRequest } = useOfficePreview();
    return (
      <>
        <button
          onClick={() => openOfficePreview({ attachmentId: 'source-file', name: 'notes.md' })}
        >
          open source
        </button>
        <output aria-label="源文件引用">
          {JSON.stringify(officeAgentRequest?.selection ?? null)}
        </output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open source' }));
  const input = (await screen.findByRole('textbox', {
    name: '编辑文档原文'
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.value).toBe('one\ntwo'));
  input.setSelectionRange(4, 7);
  fireEvent.select(input);
  fireEvent.click(screen.getByRole('button', { name: '引用选区' }));
  await waitFor(() => {
    const selection = JSON.parse(screen.getByLabelText('源文件引用').textContent || 'null');
    expect(selection).toMatchObject({
      documentId: 'source-doc',
      version: 3,
      format: 'markdown',
      startCharacter: 5,
      endCharacter: 8
    });
  });
});

it('shows a source proposal beside the document even when conversation review is mounted', async () => {
  const source: OfficeDocument = {
    documentId: 'source-proposal',
    version: 4,
    digest: 'a'.repeat(64),
    format: 'markdown',
    name: 'draft.md',
    result: {
      inspect: {
        kind: 'markdown',
        text: 'before text',
        startCharacter: 0,
        nextCharacter: 11,
        characterCount: 11,
        lineCount: 1,
        partial: false
      }
    }
  };
  const updated: OfficeDocument = {
    ...source,
    version: 5,
    digest: 'c'.repeat(64),
    result: {
      inspect: {
        kind: 'markdown',
        text: 'after text',
        startCharacter: 0,
        nextCharacter: 10,
        characterCount: 10,
        lineCount: 1,
        partial: false
      }
    }
  };
  let partiallyConfirmed = false;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'confirm') partiallyConfirmed = true;
    return partiallyConfirmed ? updated : source;
  });
  vi.mocked(listOfficeProposals).mockImplementation(async () =>
    partiallyConfirmed
      ? [
          {
            proposalId: 'proposal-continuation',
            baseVersion: 5,
            proposalDigest: 'd'.repeat(64),
            status: 'pending',
            candidate: {
              kind: 'markdown',
              commands: [
                {
                  type: 'patchSourceRange',
                  startCharacter: 6,
                  endCharacter: 10,
                  expectedText: 'text',
                  replacement: 'draft'
                }
              ]
            }
          }
        ]
      : [
          {
            proposalId: 'proposal-source',
            baseVersion: 4,
            proposalDigest: 'b'.repeat(64),
            status: 'pending',
            candidate: {
              kind: 'markdown',
              commands: [
                {
                  type: 'patchSourceRange',
                  startCharacter: 0,
                  endCharacter: 6,
                  expectedText: 'before',
                  replacement: 'after'
                },
                {
                  type: 'patchSourceRange',
                  startCharacter: 7,
                  endCharacter: 11,
                  expectedText: 'text',
                  replacement: 'draft'
                }
              ]
            }
          }
        ]
  );
  function Launcher() {
    const { openOfficePreview } = useOfficePreview();
    return (
      <button onClick={() => openOfficePreview({ attachmentId: 'source-file', name: 'draft.md' })}>
        open source
      </button>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficeConversationReview />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open source' }));
  const card = await screen.findByRole('complementary', { name: '原文 AI 修改建议' });
  expect(card.textContent).toContain('text');
  expect(card.textContent).toContain('draft');
  expect(document.querySelector('.office-proposals')).toBeNull();
  fireEvent.click(within(card).getByRole('button', { name: '仅采纳第 1 处' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'confirm',
      {
        documentId: 'source-proposal',
        proposalId: 'proposal-source',
        proposalDigest: 'b'.repeat(64),
        baseVersion: 4,
        baseDigest: 'a'.repeat(64),
        acceptedPatchIndexes: [0]
      },
      expect.any(String)
    )
  );
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe('after text')
  );
  expect(within(card).getByRole('button', { name: '采纳' })).toBeTruthy();
  expect(within(card).queryByRole('button', { name: '仅采纳第 1 处' })).toBeNull();
});

it('adds multiple selected slide objects to one collaboration handoff', async () => {
  const elements = ['标题', '图表', '说明'].map((name, index) => ({
    elementId: `object-${index}`,
    name,
    kind: 'shape',
    capability: 'editableVerified',
    transformEditable: true,
    xEmu: 914400 + index * 914400,
    yEmu: 514350,
    cxEmu: 914400,
    cyEmu: 514350,
    text: name,
    paragraphs: []
  }));
  const multiDeck: OfficeDocument = {
    ...deck,
    result: { inspect: { slides: [{ slideId: 'slide-1', elements }] } }
  };
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render' ? rendered() : multiDeck
  );
  function Launcher() {
    const { openOfficePreview, officeAgentRequest } = useOfficePreview();
    return (
      <>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <output data-testid="selected-reference-ids">
          {officeAgentRequest?.references.map((item) => item.selection.elementId).join(',') ?? ''}
        </output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  const first = await screen.findByRole('button', { name: '选择 标题' });
  const second = screen.getByRole('button', { name: '选择 图表' });
  const third = screen.getByRole('button', { name: '选择 说明' });
  fireEvent.click(first);
  fireEvent.click(third, { shiftKey: true });
  expect(first.getAttribute('aria-pressed')).toBe('true');
  expect(second.getAttribute('aria-pressed')).toBe('true');
  expect(third.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(second, { shiftKey: true });
  expect(first.getAttribute('aria-pressed')).toBe('true');
  expect(second.getAttribute('aria-pressed')).toBe('true');
  expect(third.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(third, { ctrlKey: true });
  fireEvent.click(second, { ctrlKey: true });
  expect(second.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: '引用选中' }));
  await waitFor(() =>
    expect(screen.getByTestId('selected-reference-ids').textContent).toBe('object-0,object-2')
  );
  fireEvent.click(screen.getByRole('button', { name: '删除选中对象' }));
  fireEvent.click(
    within(await screen.findByRole('dialog')).getByRole('button', { name: /确\s*认/ })
  );
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      {
        documentId: 'deck',
        baseVersion: 2,
        baseDigest: 'sha256:deck',
        commands: [
          { type: 'deleteElement', elementId: 'object-0' },
          { type: 'deleteElement', elementId: 'object-2' }
        ]
      },
      expect.any(String)
    )
  );
});

it('hands selected slide pages to the conversation with their current version', async () => {
  function Launcher() {
    const { openOfficePreview, officeAgentRequest } = useOfficePreview();
    return (
      <>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <output data-testid="page-references">
          {officeAgentRequest?.references
            .map((item) => `${item.selection.slideId}@${item.selection.version}`)
            .join(',') ?? ''}
        </output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  const strip = await screen.findByRole('navigation', { name: '幻灯片缩略图' });
  fireEvent.click(within(strip).getByRole('button', { name: '第 1 页：封面' }));
  const second = within(strip).getByRole('button', { name: '第 2 页：交接流程' });
  fireEvent.click(second, { ctrlKey: true });
  fireEvent.contextMenu(second);
  fireEvent.click(await screen.findByRole('menuitem', { name: '引用选中的 2 页' }));
  await waitFor(() =>
    expect(screen.getByTestId('page-references').textContent).toBe('slide-1@2,slide-2@2')
  );
});

it('restores the last open document per collaboration without leaking it into another session', async () => {
  function Launcher({ collaborationId }: { collaborationId: string }) {
    const { openOfficePreview, setOfficeCollaborationId } = useOfficePreview();
    return (
      <>
        <button type="button" onClick={() => setOfficeCollaborationId(collaborationId)}>
          connect {collaborationId}
        </button>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
      </>
    );
  }
  const mount = (collaborationId: string) =>
    render(
      <OfficePreviewProvider>
        <Launcher collaborationId={collaborationId} />
        <OfficeConversationReview />
        <OfficePreviewDock />
      </OfficePreviewProvider>
    );

  const first = mount('collaboration-a');
  fireEvent.click(screen.getByRole('button', { name: 'connect collaboration-a' }));
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('region', { name: '文档预览：deck.pptx' });
  first.unmount();

  const restored = mount('collaboration-a');
  fireEvent.click(screen.getByRole('button', { name: 'connect collaboration-a' }));
  await screen.findByRole('region', { name: '文档预览：deck.pptx' });
  restored.unmount();

  mount('collaboration-b');
  fireEvent.click(screen.getByRole('button', { name: 'connect collaboration-b' }));
  expect(screen.queryByRole('region', { name: '文档预览：deck.pptx' })).toBeNull();
});

it('keeps annotation authoring on the selected object and only hands notes to AI explicitly', async () => {
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'proposal-for-annotation',
      baseVersion: 2,
      proposalDigest: 'sha256:proposal-for-annotation',
      status: 'pending',
      candidate: { summary: '标题修改候选' },
      reviewScopes: [
        {
          documentId: 'deck',
          version: 2,
          digest: 'sha256:deck',
          format: 'pptx',
          slideId: 'slide-1',
          elementId: 'title-0'
        }
      ]
    }
  ]);
  function Launcher({ collaborationId }: { collaborationId: string }) {
    const {
      openOfficePreview,
      setOfficeCollaborationId,
      officeModificationAnnotations,
      officeAgentRequest,
      snapshotOfficeReviewAnnotations
    } = useOfficePreview();
    return (
      <>
        <button type="button" onClick={() => setOfficeCollaborationId(collaborationId)}>
          connect
        </button>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <output data-testid="annotation-count">{officeModificationAnnotations.length}</output>
        <output data-testid="requested-annotations">
          {officeAgentRequest?.annotations.map((item) => item.text).join('|') ?? ''}
        </output>
        <button
          type="button"
          disabled={!officeAgentRequest}
          onClick={() =>
            officeAgentRequest &&
            snapshotOfficeReviewAnnotations([
              {
                selection: officeAgentRequest.selection,
                annotations: officeAgentRequest.annotations
              }
            ])
          }
        >
          submit annotations
        </button>
      </>
    );
  }
  const mount = (collaborationId: string) =>
    render(
      <OfficePreviewProvider>
        <Launcher collaborationId={collaborationId} />
        <OfficeConversationReview />
        <OfficePreviewDock />
      </OfficePreviewProvider>
    );

  const first = mount('collaboration-a');
  fireEvent.click(screen.getByRole('button', { name: 'connect' }));
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  const title = screen.getByRole('button', { name: '选择 Title' });
  fireEvent.click(title);
  fireEvent.click(screen.getByRole('button', { name: '给 Title 添加批注' }));
  const annotationPanel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(annotationPanel).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '标题改短一些，保留绿色。' }
  });
  fireEvent.click(within(annotationPanel).getByRole('button', { name: '保存批注' }));
  await waitFor(() => expect(screen.getByTestId('annotation-count').textContent).toBe('1'));
  const bubble = screen.getByRole('button', { name: '批注 Title 1 条' });
  expect(screen.getByTestId('requested-annotations').textContent).toBe('');
  fireEvent.click(within(annotationPanel).getByRole('button', { name: '关闭批注' }));
  fireEvent.click(bubble);
  const reopened = await screen.findByRole('region', { name: '文档批注' });
  expect(reopened.textContent).toContain('标题改短一些，保留绿色。');
  expect(screen.getByTestId('requested-annotations').textContent).toBe('');
  fireEvent.click(within(reopened).getByRole('button', { name: /编辑批注：标题改短一些/ }));
  fireEvent.change(within(reopened).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '标题压缩到十二个字，保留绿色。' }
  });
  fireEvent.click(within(reopened).getByRole('button', { name: '保存批注' }));
  expect(reopened.textContent).toContain('标题压缩到十二个字，保留绿色。');
  fireEvent.click(within(reopened).getByRole('button', { name: '添加批注' }));
  fireEvent.change(within(reopened).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '临时批注' }
  });
  fireEvent.click(within(reopened).getByRole('button', { name: '保存批注' }));
  await waitFor(() => expect(screen.getByTestId('annotation-count').textContent).toBe('2'));
  fireEvent.click(within(reopened).getByRole('button', { name: '编辑批注：临时批注' }));
  fireEvent.click(within(reopened).getByRole('button', { name: '删除批注' }));
  fireEvent.click(
    within(await screen.findByRole('dialog')).getByRole('button', { name: /确\s*认/ })
  );
  await waitFor(() => expect(screen.getByTestId('annotation-count').textContent).toBe('1'));
  expect(screen.getByTestId('requested-annotations').textContent).toBe('');
  fireEvent.click(within(reopened).getByRole('button', { name: '添加到对话' }));
  await waitFor(() =>
    expect(screen.getByTestId('requested-annotations').textContent).toBe(
      '标题压缩到十二个字，保留绿色。'
    )
  );
  fireEvent.click(screen.getByRole('button', { name: 'submit annotations' }));
  expect(screen.getByRole('button', { name: /批注 Title 1 条，AI 修改待核对/ })).toBeTruthy();
  const conversationReview = screen.getByRole('region', { name: 'AI 修改核对' });
  fireEvent.click(within(conversationReview).getByRole('button', { name: /采\s*纳/ }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '批注 Title 1 条' })).toBeNull());
  first.unmount();

  const restored = mount('collaboration-a');
  fireEvent.click(screen.getByRole('button', { name: 'connect' }));
  expect(screen.getByTestId('annotation-count').textContent).toBe('1');
  restored.unmount();

  mount('collaboration-b');
  fireEvent.click(screen.getByRole('button', { name: 'connect' }));
  expect(screen.getByTestId('annotation-count').textContent).toBe('0');
});

it('supports bounded keyboard navigation from the filmstrip', async () => {
  render(<OfficePreviewSurface attachmentId="file" name="deck.pptx" onClose={() => {}} />);
  await screen.findByRole('img', { name: /^第 / });
  const first = screen.getByRole('button', { name: '第 1 页：封面' });
  const last = screen.getByRole('button', { name: '第 2 页：交接流程' });
  fireEvent.keyDown(first, { key: 'ArrowLeft' });
  expect(first.getAttribute('aria-current')).toBe('page');
  fireEvent.keyDown(first, { key: 'ArrowRight' });
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(last, { key: 'ArrowRight' });
  expect(last.getAttribute('aria-current')).toBe('page');
  fireEvent.keyDown(last, { key: 'Home' });
  await screen.findByRole('img', { name: '第 1 页：封面' });
  fireEvent.keyDown(first, { key: 'End' });
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
});

it('retries a failed open using the same request key and leaves download available', async () => {
  vi.mocked(invokeOffice).mockRejectedValueOnce(new Error('network'));
  render(<OfficePreviewSurface attachmentId="file" name="deck.pptx" onClose={() => {}} />);
  await screen.findByRole('alert');
  const firstKey = vi.mocked(invokeOffice).mock.calls[0][2];
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
  await screen.findByRole('img', { name: /^第 / });
  expect(invokeOffice).toHaveBeenNthCalledWith(2, 'open', { attachmentId: 'file' }, firstKey);
});

it('shows a newer current page immediately and refreshes the editable document', async () => {
  const updated = vi.fn();
  window.addEventListener('office-document-updated', updated);
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render' ? { ...rendered('current-page'), version: 3 } : deck
  );
  render(<OfficePreviewSurface attachmentId="file" name="deck.pptx" onClose={() => {}} />);
  const current = await screen.findByRole('img', { name: /^第 / });
  expect(current.querySelector('svg')?.textContent).toContain('current-page');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(updated).toHaveBeenCalledWith(
    expect.objectContaining({
      detail: expect.objectContaining({ documentId: deck.documentId, version: 3 })
    })
  );
  window.removeEventListener('office-document-updated', updated);
});

it('shows the outline before template-based generation and keeps template sources out of generated page thumbnails', async () => {
  const planned: OfficeDocument = {
    ...deck,
    generation: {
      id: 'planned',
      title: '模板报告',
      format: 'pptx',
      status: 'planned',
      completedPages: 0,
      designMode: 'preserveTemplate',
      replaceExisting: true,
      sourceSlideIds: ['slide-1', 'slide-2'],
      pages: [
        {
          title: '概览',
          purpose: '介绍目标',
          status: 'pending',
          templateSlideId: 'slide-1',
          templatePage: 1
        }
      ]
    }
  };
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render' ? rendered() : planned
  );
  render(<OfficePreviewSurface documentId="deck" name="模板报告.pptx" onClose={() => {}} />);
  await screen.findByText('大纲已就绪，尚未生成页面。');
  expect(screen.queryByRole('button', { name: '第 1 页：封面' })).toBeNull();
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'render')).toBe(
    false
  );
  fireEvent.click(screen.getByRole('button', { name: '查看模板与大纲' }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
  expect((screen.getByRole('textbox', { name: '大纲第 1 页主题' }) as HTMLInputElement).value).toBe(
    '概览'
  );
});

it('keeps the selected page when an earlier slide render arrives late', async () => {
  let finishFirst!: (value: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation !== 'render') return deck;
    if (input.slideId === 'slide-1')
      return new Promise((resolve) => {
        finishFirst = resolve;
      });
    return rendered('second');
  });
  render(<OfficePreviewSurface attachmentId="file" name="deck.pptx" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: '第 2 页：交接流程' }));
  const second = await screen.findByRole('img', { name: '第 2 页：交接流程' });
  await act(async () => {
    finishFirst(rendered('first'));
  });
  expect(second.querySelector('svg')?.textContent).toContain('second');
  expect(screen.queryByRole('img', { name: '第 1 页：封面' })).toBeNull();
});

it.each(['completed', 'generating'] as const)(
  'keeps generation chrome contextual in a hosted %s document',
  async (status) => {
    const generated: OfficeDocument = {
      ...deck,
      generation: {
        id: 'generation',
        title: '生成报告',
        format: 'pptx',
        status,
        completedPages: status === 'completed' ? 2 : 1,
        pages: [0, 1].map((index) => ({
          title: `主题 ${index + 1}`,
          purpose: '说明内容',
          status: status === 'completed' || index === 0 ? 'completed' : 'pending',
          slideId: `slide-${index + 1}`
        }))
      }
    };
    vi.mocked(invokeOffice).mockImplementation(async (operation) =>
      operation === 'render' ? rendered() : generated
    );
    const actions = document.createElement('div');
    document.body.append(actions);
    const view = render(
      <OfficePreviewSurface
        documentId="deck"
        name="报告.pptx"
        onClose={() => {}}
        actionsContainer={actions}
      />
    );
    await screen.findByRole('img', { name: /^第 / });
    if (status === 'completed') {
      expect(screen.queryByRole('region', { name: '逐页生成过程' })).toBeNull();
      expect(screen.queryByText('生成报告')).toBeNull();
      // Issue #93: the outline entry sits inline in the merged statusbar.
      fireEvent.click(screen.getByRole('button', { name: '编辑生成大纲' }));
      expect(await screen.findByRole('dialog')).toBeTruthy();
    } else {
      expect(screen.getByRole('region', { name: '逐页生成过程' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '编辑生成大纲' })).toBeNull();
    }
    view.unmount();
    actions.remove();
  }
);

it('counts only generated slides when enabling page movement and deletion', async () => {
  const generated: OfficeDocument = {
    ...deck,
    generation: {
      id: 'generating',
      title: '模板报告',
      format: 'pptx',
      status: 'generating',
      completedPages: 1,
      designMode: 'preserveTemplate',
      replaceExisting: true,
      sourceSlideIds: ['slide-1'],
      pages: [
        { title: '交接流程', purpose: '说明流程', status: 'completed', slideId: 'slide-2' },
        { title: '后续安排', purpose: '说明行动', status: 'pending' }
      ]
    }
  };
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render' ? rendered() : generated
  );
  render(<OfficePreviewSurface documentId="deck" name="模板报告.pptx" onClose={() => {}} />);
  await screen.findByRole('img', { name: '第 1 页：交接流程' });
  const filmstrip = screen.getByRole('navigation', { name: '幻灯片缩略图' });
  expect(within(filmstrip).getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '删除本页' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: '页面操作' })).toBeNull();
  expect(screen.queryByRole('tablist', { name: '演示文稿功能区' })).toBeNull();
});

it('follows each regenerated page while preserving page selection during ordinary edits', async () => {
  let current: OfficeDocument = {
    ...deck,
    version: 4,
    generation: {
      id: 'complete',
      title: '报告',
      format: 'pptx',
      status: 'completed',
      completedPages: 2,
      pages: [3, 4].map((version, index) => ({
        title: `主题 ${index + 1}`,
        purpose: '说明内容',
        status: 'completed',
        slideId: `slide-${index + 1}`,
        version
      }))
    }
  };
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render' ? { ...rendered(), version: current.version } : current
  );
  const refresh = async () => {
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('office-document-updated', {
          detail: { documentId: 'deck', version: current.version }
        })
      );
    });
  };
  render(<OfficePreviewSurface documentId="deck" name="报告.pptx" onClose={() => {}} />);
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  fireEvent.click(screen.getByRole('button', { name: '第 1 页：封面' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  current = {
    ...current,
    version: 5,
    generation: {
      ...current.generation!,
      pages: current.generation!.pages.map((page) => ({ ...page }))
    }
  };
  await refresh();
  expect(screen.getByRole('img', { name: '第 1 页：封面' })).toBeTruthy();

  for (const version of [6, 7]) {
    fireEvent.click(screen.getByRole('button', { name: '第 2 页：交接流程' }));
    await screen.findByRole('img', { name: '第 2 页：交接流程' });
    current = {
      ...current,
      version,
      generation: {
        ...current.generation!,
        pages: current.generation!.pages.map((page, index) =>
          index === 0 ? { ...page, version } : page
        )
      }
    };
    await refresh();
    await screen.findByRole('img', { name: '第 1 页：封面' });
  }
});

it('keeps the selected slide visible after it moves and selects its neighbor after deletion', async () => {
  let current = deck;
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render' ? { ...rendered(), version: current.version } : current
  );
  const refresh = async () => {
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('office-document-updated', {
          detail: { documentId: 'deck', version: current.version }
        })
      );
    });
  };
  render(<OfficePreviewSurface documentId="deck" name="报告.pptx" onClose={() => {}} />);
  await screen.findByRole('img', { name: '第 1 页：封面' });
  fireEvent.click(screen.getByRole('button', { name: '第 2 页：交接流程' }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  current = {
    ...deck,
    version: 3,
    result: { inspect: { slides: [...deck.result!.inspect!.slides!].reverse() } }
  };
  await refresh();
  await screen.findByRole('img', { name: '第 1 页：交接流程' });
  const filmstrip = screen.getByRole('navigation', { name: '幻灯片缩略图' });
  expect(
    within(filmstrip)
      .getByRole('button', { name: '第 1 页：交接流程' })
      .getAttribute('aria-current')
  ).toBe('page');
  current = {
    ...deck,
    version: 4,
    result: { inspect: { slides: deck.result!.inspect!.slides!.slice(0, 1) } }
  };
  await refresh();
  await screen.findByRole('img', { name: '第 1 页：封面' });
  expect(
    within(screen.getByRole('navigation', { name: '幻灯片缩略图' })).getAllByRole('button')
  ).toHaveLength(1);
});

it('keeps thumbnail navigation usable when a slide fails and allows retry', async () => {
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'render' && input.slideId === 'slide-1') throw new Error('offline');
    return operation === 'render' ? rendered('second') : deck;
  });
  render(<OfficePreviewSurface attachmentId="file" name="deck.pptx" onClose={() => {}} />);
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '第 2 页：交接流程' }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'render' ? rendered('recovered') : deck
  );
  fireEvent.click(screen.getByRole('button', { name: '第 1 页：封面' }));
  const first = await screen.findByRole('img', { name: '第 1 页：封面' });
  expect(first.querySelector('svg')?.textContent).toContain('recovered');
});

it.each(['docx', 'xlsx'] as const)(
  'keeps %s as a scrolling document without the PPT filmstrip',
  async (kind) => {
    vi.mocked(invokeOffice).mockResolvedValue({
      ...deck,
      result: {
        inspect: {
          kind,
          slides: [],
          blocks: [{ blockId: 'b', type: 'paragraph', text: '正文' }],
          text: '正文'
        }
      }
    });
    render(<OfficePreviewSurface attachmentId="file" name={`file.${kind}`} onClose={() => {}} />);
    await waitFor(() =>
      expect(document.querySelector('.office-preview-stage')?.getAttribute('aria-busy')).toBe(
        'false'
      )
    );
    expect(screen.queryByRole('navigation', { name: '幻灯片缩略图' })).toBeNull();
    expect(document.querySelector('.office-preview-stage.is-pptx')).toBeNull();
    expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'render')).toBe(
      false
    );
  }
);

it('locates proposal changes on the PPT object and confirms from a progressive review surface', async () => {
  const before = deck.result!.inspect!;
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'proposal-1',
      baseVersion: 2,
      proposalDigest: 'sha256:proposal',
      status: 'pending',
      reviewScopes: [
        {
          documentId: 'deck',
          version: 2,
          digest: 'sha256:deck',
          format: 'pptx',
          slideId: 'slide-1',
          elementId: 'title-0'
        }
      ],
      candidate: {
        comparisonBase: before,
        slides: [
          {
            ...before.slides![0]!,
            elements: [{ ...before.slides![0]!.elements[0]!, text: '精简后的封面' }]
          },
          before.slides![1]!
        ]
      }
    }
  ]);
  render(<OfficePreviewSurface attachmentId="file" name="deck.pptx" onClose={() => {}} />);
  await screen.findByRole('img', { name: /^第 / });
  const review = screen.getByRole('region', { name: '待确认提案' });
  const board = document.querySelector('.office-ppt-board');
  expect(board?.contains(review)).toBe(true);
  expect(document.querySelector('.office-preview-head + .office-proposals')).toBeNull();
  expect(document.querySelector('.office-ppt-object.has-ai-proposal')).toBeTruthy();
  fireEvent.click(within(review).getByRole('button', { name: '核对 AI 修改' }));
  expect(within(review).getByText('2 页候选内容')).toBeTruthy();
  fireEvent.click(within(review).getByRole('button', { name: '查看 1 处修改' }));
  const detail = await screen.findByRole('region', { name: '提案修改详情' });
  expect(within(detail).getByText('第 1 页 · 标题')).toBeTruthy();
  expect(within(detail).getByText('封面')).toBeTruthy();
  expect(within(detail).getByText('精简后的封面')).toBeTruthy();
  expect(document.querySelector('.office-float-overlay.office-ppt-proposal-popover')).toBeTruthy();
  fireEvent.click(within(review).getByRole('button', { name: /采\s*纳/ }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'confirm',
      {
        documentId: 'deck',
        baseVersion: 2,
        baseDigest: 'sha256:deck',
        proposalId: 'proposal-1',
        proposalDigest: 'sha256:proposal'
      },
      expect.any(String)
    )
  );
  expect((await screen.findByRole('status', { name: '提案处理结果' })).textContent).toContain(
    '已采纳 AI 修改'
  );
});

it('marks a PPT proposal from an older document version as stale and offers removal only', async () => {
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'proposal-stale',
      baseVersion: 1,
      proposalDigest: 'sha256:proposal-stale',
      status: 'pending',
      reviewScopes: [
        {
          documentId: 'deck',
          version: 1,
          digest: 'sha256:old-deck',
          format: 'pptx',
          slideId: 'slide-2',
          elementId: 'title-1'
        }
      ],
      candidate: {
        summary: '旧版本的封面修改',
        slides: [
          deck.result!.inspect!.slides![0]!,
          {
            ...deck.result!.inspect!.slides![1]!,
            elements: [{ ...deck.result!.inspect!.slides![1]!.elements[0]!, text: '旧版建议' }]
          }
        ]
      }
    }
  ]);
  render(<OfficePreviewSurface attachmentId="file" name="deck.pptx" onClose={() => {}} />);
  await screen.findByRole('img', { name: /^第 / });
  const review = screen.getByRole('region', { name: '待确认提案' });
  expect(within(review).getByText('AI 修改已过期')).toBeTruthy();
  fireEvent.click(within(review).getByRole('button', { name: '核对 AI 修改' }));
  expect(within(review).getByText('提案已过期')).toBeTruthy();
  expect(screen.getByRole('img', { name: '第 1 页：封面' })).toBeTruthy();
  expect(document.querySelector('.office-ppt-object.has-ai-proposal')).toBeNull();
  expect(within(review).queryByRole('button', { name: /采\s*纳/ })).toBeNull();
  expect(within(review).getByRole('button', { name: /移\s*除/ })).toBeTruthy();
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'confirm')).toBe(
    false
  );
});

it('navigates from a conversation diff row to the changed slide', async () => {
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'proposal-slide-two',
      baseVersion: 2,
      proposalDigest: 'sha256:proposal-slide-two',
      status: 'pending',
      candidate: {
        slides: [
          deck.result!.inspect!.slides![0]!,
          {
            ...deck.result!.inspect!.slides![1]!,
            elements: [{ ...deck.result!.inspect!.slides![1]!.elements[0]!, text: '清晰交接流程' }]
          }
        ]
      }
    }
  ]);
  function Launcher() {
    const { openOfficePreview } = useOfficePreview();
    return (
      <button onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}>
        open
      </button>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficeConversationReview />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  const review = await screen.findByRole('region', { name: 'AI 修改核对' });
  fireEvent.click(within(review).getByRole('button', { name: '1 处改动' }));
  const detail = await screen.findByRole('region', { name: '提案修改详情' });
  fireEvent.click(within(detail).getByRole('button', { name: /定位到第 2 页/ }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '选择 Title' }))
  );
  expect(within(detail).getByText('已定位')).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: /编辑.*Title/ })).toBeNull();
});

it('keeps the reviewed proposal stable across refreshes and resets on another task or document', () => {
  const proposal = (id: string) => ({
    proposalId: id,
    baseVersion: 2,
    proposalDigest: `sha256:${id}`,
    status: 'pending' as const,
    candidate: { summary: `候选 ${id}` }
  });
  const state = (documentId: string, ids: string[]) => ({
    documentId,
    version: 2,
    digest: 'sha256:deck',
    format: 'pptx' as const,
    proposals: ids.map(proposal),
    dirty: false,
    locked: false,
    busy: '',
    decision: ''
  });
  const { result, rerender } = renderHook(
    ({ review, scopeKey }) => useOfficeProposalReviewIndex(review, scopeKey),
    { initialProps: { review: state('deck', ['A', 'B', 'C']), scopeKey: 'task-one' } }
  );
  act(() => result.current.selectProposal(1));
  expect(result.current.index).toBe(1); // B
  rerender({ review: state('deck', ['B', 'C', 'A']), scopeKey: 'task-one' });
  expect(result.current.index).toBe(0); // The same B, now at the front.
  rerender({ review: state('deck', ['C', 'A']), scopeKey: 'task-one' });
  expect(result.current.index).toBe(0); // B was removed; take its previous slot.
  rerender({ review: state('other', ['X', 'Y']), scopeKey: 'task-one' });
  expect(result.current.index).toBe(0); // A new document starts at its first proposal.
  act(() => result.current.selectProposal(1));
  rerender({ review: state('other', ['X', 'Y']), scopeKey: 'task-two' });
  expect(result.current.index).toBe(0); // The same document in another task resets too.
});

it('marks a stale conversation proposal and prevents accepting it', async () => {
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'proposal-stale-conversation',
      baseVersion: 1,
      proposalDigest: 'sha256:proposal-stale-conversation',
      status: 'pending',
      candidate: { summary: '旧版本修改' }
    }
  ]);
  function Launcher() {
    const { openOfficePreview } = useOfficePreview();
    return (
      <button onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}>
        open
      </button>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficeConversationReview />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  const review = await screen.findByRole('region', { name: 'AI 修改核对' });
  expect(within(review).getByText('AI 修改已过期')).toBeTruthy();
  expect(within(review).getByRole('button', { name: /移\s*除/ })).toBeTruthy();
  expect(within(review).queryByRole('button', { name: /采\s*纳/ })).toBeNull();
});

it('keeps local proposal decisions in the conversation when the document pane is closed', async () => {
  let confirmed = false;
  vi.mocked(listOfficeProposals).mockImplementation(async () =>
    confirmed
      ? []
      : [
          {
            proposalId: 'proposal-conversation',
            baseVersion: 2,
            proposalDigest: 'sha256:proposal-conversation',
            status: 'pending',
            reviewScopes: [
              {
                documentId: 'deck',
                version: 2,
                digest: 'sha256:deck',
                format: 'pptx',
                slideId: 'slide-1',
                elementId: 'title-0'
              }
            ],
            candidate: { summary: '精简封面标题' }
          }
        ]
  );
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'confirm') confirmed = true;
    return operation === 'render' ? rendered() : deck;
  });
  function Launcher() {
    const { openOfficePreview, officePreviewOpen } = useOfficePreview();
    return (
      <>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <output data-testid="document-pane-state">{officePreviewOpen ? 'open' : 'closed'}</output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficeConversationReview />
      <OfficePreviewDock files={[]} />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: /^第 / });
  const review = await screen.findByRole('region', { name: 'AI 修改核对' });
  expect(screen.queryByRole('region', { name: '待确认提案' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '关闭文档预览' }));
  await waitFor(() => expect(screen.getByTestId('document-pane-state').textContent).toBe('closed'));
  expect(screen.queryByRole('region', { name: '文档预览：deck.pptx' })).toBeNull();
  expect(screen.getByRole('region', { name: 'AI 修改核对' })).toBe(review);
  fireEvent.click(within(review).getByRole('button', { name: /采\s*纳/ }));
  await waitFor(() => expect(confirmed).toBe(true));
  const result = await screen.findByRole('status', { name: '提案处理结果' });
  expect(result.textContent).toContain('已采纳 AI 修改');
  expect(result.textContent).toContain('精简封面标题');
});

it('rejects a proposal without changing the document or resolving the source annotation', async () => {
  let rejected = false;
  vi.mocked(listOfficeProposals).mockImplementation(async () =>
    rejected
      ? []
      : [
          {
            proposalId: 'proposal-reject',
            baseVersion: 2,
            proposalDigest: 'sha256:proposal-reject',
            status: 'pending',
            reviewScopes: [
              {
                documentId: 'deck',
                version: 2,
                digest: 'sha256:deck',
                format: 'pptx',
                slideId: 'slide-1',
                elementId: 'title-0'
              }
            ],
            candidate: { summary: '不合适的标题' }
          }
        ]
  );
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'reject') rejected = true;
    return operation === 'render' ? rendered() : deck;
  });
  function Launcher() {
    const { openOfficePreview, setOfficeCollaborationId, officeModificationAnnotations } =
      useOfficePreview();
    return (
      <>
        <button type="button" onClick={() => setOfficeCollaborationId('reject-flow')}>
          connect
        </button>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <output data-testid="reject-annotation-count">
          {officeModificationAnnotations.filter((item) => item.status === 'open').length}
        </output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficeConversationReview />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'connect' }));
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: /^第 / });
  fireEvent.click(screen.getByRole('button', { name: '选择 Title' }));
  fireEvent.click(screen.getByRole('button', { name: '给 Title 添加批注' }));
  const annotationPanel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.change(within(annotationPanel).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '标题更简洁' }
  });
  fireEvent.click(within(annotationPanel).getByRole('button', { name: '保存批注' }));
  await waitFor(() => expect(screen.getByTestId('reject-annotation-count').textContent).toBe('1'));
  const review = screen.getByRole('region', { name: 'AI 修改核对' });
  fireEvent.click(within(review).getByRole('button', { name: '不采用' }));
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith(
      'reject',
      expect.objectContaining({ proposalId: 'proposal-reject' }),
      expect.any(String)
    )
  );
  expect((await screen.findByRole('status', { name: '提案处理结果' })).textContent).toContain(
    '未采用，文档没有变化'
  );
  expect(screen.getByTestId('reject-annotation-count').textContent).toBe('1');
  expect(screen.getByRole('button', { name: '批注 Title 1 条' })).toBeTruthy();
});

it('keeps multiple same-document proposals scoped to their exact submitted annotations', async () => {
  const firstSelection = {
    documentId: 'deck',
    version: 2,
    digest: 'sha256:deck',
    format: 'pptx' as const,
    name: 'deck.pptx',
    attachmentId: 'file',
    slideId: 'slide-1',
    elementId: 'title-0',
    label: '第 1 页：封面 · Title'
  };
  const secondSelection = {
    ...firstSelection,
    slideId: 'slide-2',
    elementId: 'title-1',
    label: '第 2 页：交接流程 · Title'
  };
  const notes = [
    {
      id: 'note-first',
      selection: firstSelection,
      text: '封面标题更短',
      status: 'open' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    {
      id: 'note-second',
      selection: secondSelection,
      text: '第二页标题更明确',
      status: 'open' as const,
      createdAt: '2026-01-01T00:01:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z'
    }
  ];
  window.localStorage.setItem(
    'tlaic.office-modification-annotations.v1:multi-proposal-flow',
    JSON.stringify(notes)
  );
  let firstRejected = false;
  let secondConfirmed = false;
  const proposals = () => [
    ...(!firstRejected
      ? [
          {
            proposalId: 'proposal-first',
            baseVersion: 2,
            proposalDigest: 'sha256:proposal-first',
            status: 'pending' as const,
            reviewScopes: [firstSelection],
            candidate: {
              comparisonBase: deck.result!.inspect,
              slides: [
                {
                  ...deck.result!.inspect!.slides![0]!,
                  elements: [
                    { ...deck.result!.inspect!.slides![0]!.elements[0]!, text: '精简封面' }
                  ]
                },
                deck.result!.inspect!.slides![1]!
              ]
            }
          }
        ]
      : []),
    ...(!secondConfirmed
      ? [
          {
            proposalId: 'proposal-second',
            baseVersion: 2,
            proposalDigest: 'sha256:proposal-second',
            status: 'pending' as const,
            reviewScopes: [secondSelection],
            candidate: {
              comparisonBase: deck.result!.inspect,
              slides: [
                deck.result!.inspect!.slides![0]!,
                {
                  ...deck.result!.inspect!.slides![1]!,
                  elements: [
                    { ...deck.result!.inspect!.slides![1]!.elements[0]!, text: '清晰交接流程' }
                  ]
                }
              ]
            }
          }
        ]
      : [])
  ];
  vi.mocked(listOfficeProposals).mockImplementation(async () => proposals());
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'render') return rendered(String(input.slideId));
    if (operation === 'reject') firstRejected = true;
    if (operation === 'confirm') secondConfirmed = true;
    return deck;
  });
  function Launcher() {
    const {
      openOfficePreview,
      setOfficeCollaborationId,
      officeModificationAnnotations,
      snapshotOfficeReviewAnnotations
    } = useOfficePreview();
    return (
      <>
        <button type="button" onClick={() => setOfficeCollaborationId('multi-proposal-flow')}>
          connect
        </button>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <button
          type="button"
          onClick={() =>
            snapshotOfficeReviewAnnotations(
              officeModificationAnnotations.map((annotation) => ({
                selection: annotation.selection,
                annotations: [annotation]
              }))
            )
          }
        >
          submit both
        </button>
        <output data-testid="multi-open-count">
          {officeModificationAnnotations.filter((item) => item.status === 'open').length}
        </output>
        <output data-testid="multi-resolved-count">
          {officeModificationAnnotations.filter((item) => item.status === 'resolved').length}
        </output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficeConversationReview />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'connect' }));
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  fireEvent.click(screen.getByRole('button', { name: 'submit both' }));
  const review = screen.getByRole('region', { name: 'AI 修改核对' });
  fireEvent.click(within(review).getByRole('button', { name: '不采用' }));
  await waitFor(() => expect(firstRejected).toBe(true));
  expect(screen.getByTestId('multi-open-count').textContent).toBe('2');
  expect(screen.getByTestId('multi-resolved-count').textContent).toBe('0');
  fireEvent.click(within(review).getByRole('button', { name: '在文档中查看' }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  fireEvent.click(within(review).getByRole('button', { name: /采\s*纳/ }));
  await waitFor(() => expect(secondConfirmed).toBe(true));
  await waitFor(() => expect(screen.getByTestId('multi-open-count').textContent).toBe('1'));
  expect(screen.getByTestId('multi-resolved-count').textContent).toBe('1');
});

it('keeps a comment open when it was edited after the AI submission snapshot', async () => {
  const selection = {
    documentId: 'deck',
    version: 2,
    digest: 'sha256:deck',
    format: 'pptx' as const,
    name: 'deck.pptx',
    attachmentId: 'file',
    slideId: 'slide-1',
    elementId: 'title-0',
    label: '第 1 页：封面 · Title'
  };
  window.localStorage.setItem(
    'tlaic.office-modification-annotations.v1:edited-after-submit',
    JSON.stringify([
      {
        id: 'note-edited',
        selection,
        text: '标题改短',
        status: 'open',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ])
  );
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'proposal-edited',
      baseVersion: 2,
      proposalDigest: 'sha256:proposal-edited',
      status: 'pending',
      reviewScopes: [selection],
      candidate: { summary: '标题候选' }
    }
  ]);
  function Launcher() {
    const {
      openOfficePreview,
      setOfficeCollaborationId,
      officeModificationAnnotations,
      snapshotOfficeReviewAnnotations
    } = useOfficePreview();
    return (
      <>
        <button type="button" onClick={() => setOfficeCollaborationId('edited-after-submit')}>
          connect
        </button>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <button
          type="button"
          onClick={() =>
            snapshotOfficeReviewAnnotations([
              { selection, annotations: officeModificationAnnotations }
            ])
          }
        >
          submit note
        </button>
        <output data-testid="edited-open-count">
          {officeModificationAnnotations.filter((item) => item.status === 'open').length}
        </output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficeConversationReview />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'connect' }));
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  fireEvent.click(screen.getByRole('button', { name: 'submit note' }));
  fireEvent.click(screen.getByRole('button', { name: /批注 Title 1 条，AI 修改待核对/ }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  fireEvent.click(within(panel).getByRole('button', { name: '编辑批注：标题改短' }));
  fireEvent.change(within(panel).getByRole('textbox', { name: '批注内容' }), {
    target: { value: '标题改成十个字，并保留颜色' }
  });
  fireEvent.click(within(panel).getByRole('button', { name: '保存批注' }));
  fireEvent.click(within(panel).getByRole('button', { name: '关闭批注' }));
  const review = screen.getByRole('region', { name: 'AI 修改核对' });
  fireEvent.click(within(review).getByRole('button', { name: /采\s*纳/ }));
  expect((await screen.findByRole('status', { name: '提案处理结果' })).textContent).toContain(
    '1 条已更新批注仍保留'
  );
  expect(screen.getByTestId('edited-open-count').textContent).toBe('1');
});

it('lets a human rebind a stale annotation to the current object instead of losing the instruction', async () => {
  window.localStorage.setItem(
    'tlaic.office-modification-annotations.v1:stale-flow',
    JSON.stringify([
      {
        id: 'stale-note',
        selection: {
          documentId: 'deck',
          version: 1,
          digest: 'sha256:old',
          format: 'pptx',
          name: 'deck.pptx',
          attachmentId: 'file',
          slideId: 'slide-1',
          elementId: 'title-0',
          label: '第 1 页：封面 · Title'
        },
        text: '沿用这条修改要求',
        status: 'open',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ])
  );
  function Launcher() {
    const { openOfficePreview, setOfficeCollaborationId, officeAgentRequest } = useOfficePreview();
    return (
      <>
        <button type="button" onClick={() => setOfficeCollaborationId('stale-flow')}>
          connect
        </button>
        <button
          type="button"
          onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
        >
          open
        </button>
        <output data-testid="rebound-request">
          {officeAgentRequest?.annotations.map((item) => item.text).join('|') ?? ''}
        </output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'connect' }));
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: /^第 / });
  fireEvent.click(screen.getByRole('button', { name: '批注 Title 1 条' }));
  const panel = await screen.findByRole('region', { name: '文档批注' });
  expect(panel.textContent).toContain('文档已更新，可重新关联后继续使用');
  fireEvent.click(within(panel).getByRole('button', { name: '重新关联' }));
  await waitFor(() => expect(panel.textContent).not.toContain('文档已更新'));
  fireEvent.click(within(panel).getByRole('button', { name: '添加到对话' }));
  await waitFor(() =>
    expect(screen.getByTestId('rebound-request').textContent).toBe('沿用这条修改要求')
  );
});

it('keeps one shared surface and ignores delayed results when opening another file', async () => {
  let finishOld!: (value: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'open' && input.attachmentId === 'old')
      return new Promise((resolve) => {
        finishOld = resolve;
      });
    return operation === 'render' ? rendered('new') : deck;
  });
  function Launcher() {
    const { openOfficePreview } = useOfficePreview();
    return (
      <>
        {['old', 'new'].map((id) => (
          <button
            key={id}
            onClick={() => openOfficePreview({ attachmentId: id, name: `${id}.pptx` })}
          >
            {id}
          </button>
        ))}
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'old' }));
  await waitFor(() => expect(finishOld).toBeTypeOf('function'));
  expect(screen.queryByRole('region', { name: '文档预览：old.pptx' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'new' }));
  await screen.findByRole('img', { name: /^第 / });
  await act(async () => {
    finishOld({ ...deck, documentId: 'old' });
  });
  expect(screen.getAllByRole('region', { name: /^文档预览：/ })).toHaveLength(1);
  expect(screen.getByRole('region', { name: '文档预览：new.pptx' })).toBeTruthy();
  expect(invokeOffice).not.toHaveBeenCalledWith(
    'render',
    expect.objectContaining({ documentId: 'old' })
  );
});

it('does not reopen a document after its unresolved attachment open was dismissed', async () => {
  let finish!: (view: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const { result } = renderHook(useOfficePreview, { wrapper: OfficePreviewProvider });
  let opened!: boolean | Promise<boolean>;
  act(() => {
    opened = result.current.openOfficePreview({ attachmentId: 'delayed', name: 'notes.docx' });
  });
  act(() => result.current.closeOfficePreview());
  await act(async () => {
    finish(deck);
    expect(await opened).toBe(false);
  });
  expect(result.current.officeFile).toBeUndefined();
  expect(result.current.officePreviewOpen).toBe(false);
});

it('reports an attachment identity conflict before mounting either saved document', async () => {
  vi.mocked(invokeOffice).mockRejectedValue(
    new ApiError(409, 'Conflict', { code: 'identity_conflict' })
  );
  const { result } = renderHook(useOfficePreview, { wrapper: OfficePreviewProvider });
  await act(async () => {
    expect(
      await result.current.openOfficePreview({ attachmentId: 'ambiguous', name: '同名.docx' })
    ).toBe(false);
  });
  expect(result.current.officeOpenError).toContain('所有内容均已保留');
  expect(result.current.officeFile).toBeUndefined();
});

it('preserves the actual editor node, selection and scroll through first-send workspace admission', async () => {
  const file = { documentId: 'live-document', name: 'notes.md' };
  const source: OfficeDocument = {
    documentId: file.documentId,
    version: 3,
    digest: 'a'.repeat(64),
    format: 'markdown',
    name: file.name,
    result: {
      inspect: {
        kind: 'markdown',
        encoding: 'utf-8',
        text: 'one\ntwo',
        startCharacter: 0,
        nextCharacter: 7,
        characterCount: 7,
        lineCount: 2,
        partial: false
      }
    }
  };
  vi.mocked(invokeOffice).mockResolvedValue(source);
  function Workspace({
    scope,
    continuation
  }: {
    scope: string;
    continuation?: EditorScopeContinuation;
  }) {
    const { setOfficeCollaborationId, openOfficePreview } = useOfficePreview();
    useEffect(() => {
      setOfficeCollaborationId(scope, { restorePreview: false });
      void openOfficePreview(file);
    }, [scope, setOfficeCollaborationId, openOfficePreview]);
    return (
      <FileEditingProvider draftScope={scope} continuation={continuation}>
        <OfficePreviewDock files={[file]} />
      </FileEditingProvider>
    );
  }
  const view = (scope: string, continuation?: EditorScopeContinuation) => (
    <OfficePreviewProvider>
      <Workspace scope={scope} continuation={continuation} />
    </OfficePreviewProvider>
  );
  const mounted = render(view('account:new'));
  const input = (await screen.findByRole('textbox', {
    name: '编辑文档原文'
  })) as HTMLTextAreaElement;
  input.setSelectionRange(4, 7);
  fireEvent.select(input);
  input.scrollTop = 120;
  mounted.rerender(
    view('account:session', { from: 'account:new', to: 'account:session', key: 'admission' })
  );
  await waitFor(() => expect(screen.getByRole('textbox', { name: '编辑文档原文' })).toBe(input));
  expect(input.selectionStart).toBe(4);
  expect(input.selectionEnd).toBe(7);
  expect(input.scrollTop).toBe(120);
  mounted.rerender(view('account:other'));
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: '编辑文档原文' })).not.toBe(input)
  );
});

it('does not create an independent editor outside a collaboration workspace', () => {
  function IsolatedLauncher() {
    const { openOfficePreview } = useOfficePreview();
    return (
      <button onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}>
        open
      </button>
    );
  }
  render(<IsolatedLauncher />);
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  expect(screen.queryByRole('region', { name: /^文档预览：/ })).toBeNull();
  expect(invokeOffice).not.toHaveBeenCalledWith('open', expect.anything(), expect.anything());
});

it('renders inside the workspace grid pane that pushes content aside, without any overlay', async () => {
  function Workspace() {
    return (
      <OfficePreviewProvider>
        <DockLauncher />
        <OfficePreviewDock />
      </OfficePreviewProvider>
    );
  }
  function DockLauncher() {
    const { openOfficePreview } = useOfficePreview();
    return (
      <button
        type="button"
        onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}
      >
        open
      </button>
    );
  }
  render(<Workspace />);
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: /^第 / });
  expect(document.querySelector('.office-preview-surface.is-docked')).toBeTruthy();
  expect(document.querySelector('.ant-drawer')).toBeNull();
});

it('hides the document for another context panel and reopens the same editor session', async () => {
  function Launcher() {
    const { openOfficePreview, closeOfficePreview } = useOfficePreview();
    return (
      <>
        <button onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}>
          open
        </button>
        <button onClick={closeOfficePreview}>show another panel</button>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: /^第 / });
  const surface = screen.getByRole('region', { name: '文档预览：deck.pptx' });
  const openCount = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([operation]) => operation === 'open').length;
  expect(openCount).toBe(1);
  const inspectCount = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([operation]) => operation === 'inspect').length;
  fireEvent.click(screen.getByRole('button', { name: 'show another panel' }));
  expect(screen.queryByRole('region', { name: '文档预览：deck.pptx' })).toBeNull();
  expect(surface.isConnected).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  expect(await screen.findByRole('region', { name: '文档预览：deck.pptx' })).toBe(surface);
  expect(
    vi.mocked(invokeOffice).mock.calls.filter(([operation]) => operation === 'inspect')
  ).toHaveLength(inspectCount);
});

it('reopens a hidden document at its cited page without reopening the editor session', async () => {
  function Launcher() {
    const { openOfficePreview, closeOfficePreview, focusOfficeSelection } = useOfficePreview();
    return (
      <>
        <button onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}>
          open
        </button>
        <button onClick={closeOfficePreview}>hide</button>
        <button
          onClick={() =>
            focusOfficeSelection({
              attachmentId: 'file',
              documentId: 'deck',
              version: 2,
              digest: 'sha256:deck',
              format: 'pptx',
              name: 'deck.pptx',
              slideId: 'slide-2',
              label: '第 2 页'
            })
          }
        >
          locate cited page
        </button>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  const surface = screen.getByRole('region', { name: '文档预览：deck.pptx' });
  fireEvent.click(screen.getByRole('button', { name: 'hide' }));
  expect(screen.queryByRole('region', { name: '文档预览：deck.pptx' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'locate cited page' }));
  expect(screen.getByRole('region', { name: '文档预览：deck.pptx' })).toBe(surface);
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  expect(
    vi.mocked(invokeOffice).mock.calls.filter(([operation]) => operation === 'open')
  ).toHaveLength(1);
});

it('keeps page navigation and outline mode available when the thumbnail rail is collapsed', async () => {
  render(<OfficePreviewSurface attachmentId="file" name="交接培训.pptx" onClose={() => {}} />);
  await screen.findByRole('img', { name: '第 1 页：封面' });
  fireEvent.click(screen.getByRole('button', { name: '收起缩略图' }));
  expect(screen.queryByRole('navigation', { name: '幻灯片缩略图' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '下一页幻灯片' }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  expect(screen.getByRole('button', { name: '下一页幻灯片' }).hasAttribute('disabled')).toBe(true);

  const outlineControl = screen.getByRole('button', { name: '大纲' });
  fireEvent.click(outlineControl);
  const outline = await screen.findByRole('navigation', { name: '幻灯片大纲' });
  expect(within(outline).getByRole('button', { current: 'page' }).textContent).toMatch(/^2\./);
  fireEvent.click(within(outline).getByRole('button', { name: /^1\./ }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  expect(outlineControl.getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(screen.getByRole('button', { name: '展开缩略图' }));
  const strip = screen.getByRole('navigation', { name: '幻灯片缩略图' });
  expect(within(strip).getByRole('button', { current: 'page' }).getAttribute('aria-label')).toBe(
    '第 1 页：封面'
  );
});

it('hosts slide tools above the canvas and retains their state while toggling thumbnails', async () => {
  const mounted = render(
    <OfficePreviewSurface attachmentId="file" name="交接培训.pptx" onClose={() => {}} />
  );
  await screen.findByRole('img', { name: '第 1 页：封面' });
  const host = mounted.container.querySelector('.office-document-toolbar')!;
  const stage = mounted.container.querySelector('.office-preview-stage')!;
  const canvas = mounted.container.querySelector('.office-ppt-editor')!;
  expect(host.contains(screen.getByRole('tablist', { name: 'PPT 工具栏' }))).toBe(true);
  expect(stage.contains(host)).toBe(false);
  fireEvent.click(screen.getByRole('tab', { name: '插入' }));
  fireEvent.click(screen.getByRole('button', { name: '工具栏切换' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '简约工具栏' }));
  const toolbar = screen.getByRole('toolbar', { name: 'PPT 简约工具栏' });
  fireEvent.click(screen.getByRole('button', { name: '收起缩略图' }));
  expect(screen.getByRole('toolbar', { name: 'PPT 简约工具栏' })).toBe(toolbar);
  expect(mounted.container.querySelector('.office-ppt-editor')).toBe(canvas);
  fireEvent.click(screen.getByRole('button', { name: '展开缩略图' }));
  expect(host.contains(toolbar)).toBe(true);
  expect(mounted.container.querySelector('.office-ppt-editor')).toBe(canvas);
  fireEvent.click(screen.getByRole('button', { name: '工具栏切换' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '专业工具栏' }));
  expect(screen.getByRole('tab', { name: '插入' }).getAttribute('aria-selected')).toBe('true');
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
  mounted.unmount();
  expect(host.querySelector('.office-ppt-toolbar-shell')).toBeNull();
});

it('references the current page while the conversation stays mounted', async () => {
  function Launcher() {
    const { openOfficePreview, officeAgentRequest } = useOfficePreview();
    return (
      <>
        <button onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}>
          open
        </button>
        <output aria-label="AI 引用">{officeAgentRequest?.selection.slideId}</output>
      </>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'open' }));
  await screen.findByRole('img', { name: '第 1 页：封面' });
  fireEvent.click(screen.getByRole('button', { name: '下一页幻灯片' }));
  await screen.findByRole('img', { name: '第 2 页：交接流程' });
  fireEvent.click(screen.getByRole('button', { name: '交给 AI 修改' }));
  expect(screen.getByLabelText('AI 引用').textContent).toBe('slide-2');
});

it('resizes the whole document pane through a captured drag, with bounds and keyboard reset', async () => {
  const resize = { width: 800, min: 360, max: 1200, onResize: vi.fn(), onReset: vi.fn() };
  function Launcher() {
    const { openOfficePreview } = useOfficePreview();
    return (
      <button onClick={() => openOfficePreview({ attachmentId: 'file', name: 'deck.pptx' })}>
        open
      </button>
    );
  }
  render(
    <OfficePreviewProvider>
      <Launcher />
      <OfficePreviewDock resize={resize} />
    </OfficePreviewProvider>
  );
  fireEvent.click(screen.getByText('open'));
  await screen.findByRole('img', { name: /^第 / });
  const handle = screen.getByRole('separator', { name: '调整文档预览宽度' });
  let captured = false;
  Object.assign(handle, {
    setPointerCapture: () => {
      captured = true;
    },
    hasPointerCapture: () => captured,
    releasePointerCapture: () => {
      captured = false;
    }
  });
  fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 800 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 650 });
  expect(resize.onResize).toHaveBeenLastCalledWith(650);
  fireEvent.pointerUp(handle, { pointerId: 1 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 100 });
  expect(resize.onResize).toHaveBeenCalledOnce();
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(resize.onResize).toHaveBeenLastCalledWith(824);
  fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  expect(resize.onResize).toHaveBeenLastCalledWith(776);
  fireEvent.keyDown(handle, { key: 'End' });
  expect(resize.onResize).toHaveBeenLastCalledWith(1200);
  fireEvent.keyDown(handle, { key: 'Home' });
  expect(resize.onResize).toHaveBeenLastCalledWith(360);
  fireEvent.doubleClick(handle);
  expect(resize.onReset).toHaveBeenCalledOnce();
});

it('shares a document action row without covering content or duplicating document headers', async () => {
  const props = {
    tabs: [
      {
        key: 'deck',
        kind: 'document' as const,
        title: '交接培训.pptx',
        file: { documentId: 'deck', name: '交接培训.pptx' }
      },
      { key: 'start', kind: 'start' as const, title: '新标签页' }
    ],
    active: 'deck',
    full: false,
    documentTabKey: 'deck',
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onHide: vi.fn(),
    onNew: vi.fn(),
    onToggleFull: vi.fn(),
    renderTab: () => null,
    documentPane: (actionsContainer: HTMLElement | null) => (
      <OfficePreviewSurface
        documentId="deck"
        name="交接培训.pptx"
        onClose={() => {}}
        actionsContainer={actionsContainer}
      />
    )
  };
  const onReferenceFocus = vi.fn();
  const references = [
    {
      selection: {
        documentId: 'deck',
        version: 1,
        digest: 'a'.repeat(64),
        format: 'pptx' as const,
        name: '交接培训.pptx',
        label: '第 1 页：封面',
        slideId: 'slide-1'
      },
      annotations: []
    }
  ];
  function RegisterReferences() {
    useOfficeReferenceSettings({ references, onFocus: onReferenceFocus });
    return null;
  }
  const { rerender } = render(<SessionTabs {...props} />, {
    wrapper: ({ children }) => (
      <OfficeReferenceSettingsProvider>
        <RegisterReferences />
        {children}
      </OfficeReferenceSettingsProvider>
    )
  });
  await screen.findByRole('img', { name: '第 1 页：封面' });
  const editor = screen.getByRole('region', { name: '文档预览：交接培训.pptx' });
  // Issue #93: the compact office head merged into the statusbar, so the
  // document area starts directly at its toolbar and keeps one merged row.
  expect(editor.querySelector('.office-preview-head')).toBeNull();
  expect(screen.queryByRole('button', { name: '关闭文档预览' })).toBeNull();
  const statusbar = screen.getByLabelText('文档状态栏');
  expect(within(editor).getByRole('button', { name: '撤销' })).toBeTruthy();
  expect(within(statusbar).queryByRole('button', { name: '撤销' })).toBeNull();
  expect(within(editor).getByRole('button', { name: '重做' })).toBeTruthy();
  expect(within(statusbar).getByRole('button', { name: '保存' })).toBeTruthy();
  expect(
    screen.getByRole('button', { name: '保存' }).closest('.keeco-editor-tab-header')
  ).toBeNull();
  expect(editor.querySelectorAll('.office-document-toolbar')).toHaveLength(1);
  expect(
    editor
      .querySelector('.office-document-toolbar')
      ?.contains(screen.getByRole('button', { name: '撤销' }))
  ).toBe(true);
  fireEvent.click(within(statusbar).getByRole('button', { name: '查看 1 处引用' }));
  const card = await screen.findByRole('region', { name: '文档引用' });
  fireEvent.click(within(card).getByRole('button', { name: '交接培训.pptx 第 1 页：封面' }));
  expect(onReferenceFocus).toHaveBeenCalledExactlyOnceWith(references[0]!.selection);
  // Issue #93: the former "more" popover items sit inline in the statusbar.
  expect(within(statusbar).getByRole('button', { name: '刷新文档' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下载 交接培训.pptx' }));
  const exportDialog = await screen.findByRole('dialog', { name: '导出文档' });
  expect(within(exportDialog).getByText('交接培训.pptx')).toBeTruthy();
  expect(within(exportDialog).getByText('PPTX')).toBeTruthy();
  expect(downloadOfficeAttachment).not.toHaveBeenCalled();
  fireEvent.click(within(exportDialog).getByRole('button', { name: /下\s*载/ }));
  await waitFor(() =>
    expect(downloadOfficeAttachment).toHaveBeenCalledWith('current-export', '交接培训.pptx')
  );
  expect(within(editor).getByRole('button', { name: '放映' })).toBeTruthy();
  rerender(<SessionTabs {...props} active="start" />);
  expect(screen.queryByRole('button', { name: '刷新文档' })).toBeNull();
  rerender(<SessionTabs {...props} />);
  expect(screen.getByRole('region', { name: '文档预览：交接培训.pptx' })).toBe(editor);
}, 60_000);

it('omits the entire redundant header for a tab-hosted source document', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    documentId: 'source',
    name: '说明.md',
    format: 'markdown',
    version: 1,
    digest: 'source',
    result: {
      inspect: {
        kind: 'markdown',
        text: '# 说明',
        encoding: 'utf-8',
        characterCount: 4,
        startCharacter: 0,
        nextCharacter: 4,
        lineCount: 1,
        partial: false
      }
    }
  });
  const host = render(<div data-testid="source-actions" />);
  render(
    <OfficePreviewSurface
      documentId="source"
      name="说明.md"
      onClose={() => {}}
      actionsContainer={host.getByTestId('source-actions')}
    />
  );
  await screen.findByRole('textbox', { name: '编辑文档原文' });
  expect(screen.queryByText('说明.md')).toBeNull();
  expect(screen.queryByText('UTF-8')).toBeNull();
  expect(document.querySelector('.office-source-toolbar')).toBeNull();
  expect(document.querySelector('.office-source-pagination')).toBeNull();
  expect(document.querySelector('.office-preview-head')).toBeNull();
  expect(screen.queryByRole('toolbar', { name: '文档编辑工具' })).toBeNull();
  expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
});

it('retains independent document drafts across tab switches and guards every open editor', async () => {
  const a = { documentId: 'retained-a', name: 'a.md' },
    b = { documentId: 'retained-b', name: 'b.md' };
  vi.mocked(invokeOffice).mockImplementation(async (_operation, input) => {
    const id = input.documentId === b.documentId ? b.documentId : a.documentId;
    return {
      documentId: id,
      name: id + '.md',
      format: 'markdown',
      version: 1,
      digest: id,
      result: {
        inspect: {
          kind: 'markdown',
          text: id,
          encoding: 'utf-8',
          characterCount: id.length,
          startCharacter: 0,
          nextCharacter: id.length,
          lineCount: 1,
          partial: false
        }
      }
    };
  });
  let office: ReturnType<typeof useOfficePreview>;
  function Host() {
    office = useOfficePreview();
    return (
      <>
        <button onClick={() => office.openOfficePreview(a)}>A</button>
        <button onClick={() => office.openOfficePreview(b)}>B</button>
        <OfficePreviewDock files={[a, b]} actionsContainer={null} />
      </>
    );
  }

  render(
    <App>
      <OfficePreviewProvider>
        <Host />
      </OfficePreviewProvider>
    </App>
  );
  fireEvent.click(screen.getByRole('button', { name: 'A' }));
  const input = await screen.findByRole('textbox', { name: '编辑文档原文' });
  fireEvent.change(input, { target: { value: 'unsaved A' } });
  fireEvent.click(screen.getByRole('button', { name: 'B' }));
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe(b.documentId)
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(office!.officeDocumentId).toBe(b.documentId);
  let closeDecision!: Promise<boolean> | boolean | undefined;
  await act(async () => {
    closeDecision = office!.canCloseOfficeDocument?.(a);
  });
  fireEvent.click(await screen.findByRole('button', { name: '继续编辑' }));
  expect(await closeDecision).toBe(false);
  let leaveDecision!: Promise<boolean> | boolean | undefined;
  await act(async () => {
    leaveDecision = office!.canLeaveOfficeDocument?.();
  });
  fireEvent.click((await screen.findAllByRole('button', { name: '继续编辑' })).at(-1)!);
  expect(await leaveDecision).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'A' }));
  await waitFor(() => expect(screen.getByRole('textbox', { name: '编辑文档原文' })).toBe(input));
  expect((input as HTMLTextAreaElement).value).toBe('unsaved A');
  expect(office!.officeDocumentId).toBe(a.documentId);
});

it('mounts background file sessions even when a non-document tab is selected after reload', async () => {
  vi.mocked(invokeOffice).mockResolvedValue({
    documentId: 'background',
    version: 1,
    digest: 'base',
    format: 'docx',
    result: { inspect: { kind: 'docx', blocks: [] } }
  });
  render(
    <App>
      <OfficePreviewProvider>
        <OfficePreviewDock files={[{ documentId: 'background', name: 'background.docx' }]} />
      </OfficePreviewProvider>
    </App>
  );
  await waitFor(() =>
    expect(invokeOffice).toHaveBeenCalledWith('inspect', { documentId: 'background' })
  );
  expect(screen.queryByRole('complementary', { name: '文档工作区' })).toBeNull();
});

it('focuses the exact cited slide object repeatedly without entering text edit or duplicating it', async () => {
  const props = { documentId: 'deck', name: '引用.pptx', onClose: () => {} };
  const mounted = render(<OfficeDocumentEditor {...props} />);
  await screen.findByRole('button', { name: '选择 Title' });
  const selection: OfficeSelection = {
    documentId: 'deck',
    version: 2,
    digest: 'sha256:deck',
    format: 'pptx',
    name: '引用.pptx',
    label: '第二页标题',
    slideId: 'slide-2',
    elementId: 'title-1'
  };
  for (const id of ['first', 'again']) {
    mounted.rerender(<OfficeDocumentEditor {...props} focusRequest={{ id, selection }} />);
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-office-element')).toBe('title-1')
    );
    expect(screen.getByRole('button', { name: '选择 Title' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(screen.queryByRole('textbox', { name: '编辑 Title' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '上一页幻灯片' }));
  }
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('repeatedly focuses the exact Word review scope and lets a later conversation citation take over', async () => {
  const word: OfficeDocument = {
    documentId: 'review-word',
    version: 2,
    digest: 'word-2',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '保持第一段' },
          { blockId: 'p2', type: 'paragraph', text: '请核对金额来源' }
        ]
      }
    }
  };
  vi.mocked(invokeOffice).mockResolvedValue(word);
  const scope: OfficeSelection = {
    documentId: word.documentId,
    version: 2,
    digest: word.digest,
    format: 'docx',
    name: '核对.docx',
    label: '核对金额',
    blockId: 'p2',
    startCharacter: 1,
    endCharacter: 5
  };
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'word-review',
      baseVersion: 2,
      proposalDigest: 'review-digest',
      status: 'pending',
      reviewScopes: [scope],
      candidate: {
        kind: 'docx',
        blocks: [{ blockId: 'p2', type: 'paragraph', text: '请核实金额来源' }]
      }
    }
  ]);
  let actions: import('./OfficeDocumentEditor').OfficeProposalReviewActions | undefined;
  const props = {
    documentId: word.documentId,
    name: '核对.docx',
    onClose: () => {},
    registerProposalReviewActions: (
      next?: import('./OfficeDocumentEditor').OfficeProposalReviewActions
    ) => {
      actions = next;
    }
  };
  const mounted = render(<OfficeDocumentEditor {...props} />);
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  const second = screen.getByRole('textbox', { name: '编辑第 2 段' });
  await waitFor(() => expect(actions).toBeDefined());
  for (let i = 0; i < 2; i++) {
    act(() => actions!.focus('word-review'));
    await waitFor(() => expect(document.activeElement).toBe(second));
    expect(window.getSelection()?.toString()).toBe('核对金额');
    act(() => first.focus());
  }
  mounted.rerender(
    <OfficeDocumentEditor
      {...props}
      focusRequest={{
        id: 'later-citation',
        selection: { ...scope, blockId: 'p1', startCharacter: 0, endCharacter: 2 }
      }}
    />
  );
  await waitFor(() => expect(document.activeElement).toBe(first));
  expect(window.getSelection()?.toString()).toBe('保持');
  act(() => actions!.navigate('word-review', 'word:p2'));
  await waitFor(() => expect(document.activeElement).toBe(second));
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('previews a Word reference without stealing focus or replaying an older citation when hover ends', async () => {
  const word: OfficeDocument = {
    documentId: 'hover-word',
    version: 1,
    digest: 'word-1',
    format: 'docx',
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '第一段原文' },
          { blockId: 'p2', type: 'paragraph', text: '第二段原文' }
        ]
      }
    }
  };
  vi.mocked(invokeOffice).mockResolvedValue(word);
  const selection: OfficeSelection = {
    documentId: word.documentId,
    version: 1,
    digest: word.digest,
    format: 'docx',
    name: '引用.docx',
    label: '第一段',
    blockId: 'p1',
    startCharacter: 0,
    endCharacter: 2
  };
  function PreviewControl() {
    const { show } = useOfficeReferencePreview();
    return (
      <button
        onMouseEnter={() => show({ ...selection, blockId: 'p2' })}
        onMouseLeave={() => show()}
      >
        预览第二段
      </button>
    );
  }
  render(
    <OfficeReferenceSettingsProvider>
      <PreviewControl />
      <OfficeDocumentEditor
        documentId={word.documentId}
        name="引用.docx"
        onClose={() => {}}
        focusRequest={{ id: 'initial-citation', selection }}
      />
    </OfficeReferenceSettingsProvider>
  );
  const first = await screen.findByRole('textbox', { name: '编辑第 1 段' });
  await waitFor(() => expect(document.activeElement).toBe(first));
  const control = screen.getByRole('button', { name: '预览第二段' });
  act(() => control.focus());
  fireEvent.mouseEnter(control);
  await waitFor(() =>
    expect(
      screen.getByRole('textbox', { name: '编辑第 2 段' }).closest('.office-reference-pulse')
    ).not.toBeNull()
  );
  expect(document.activeElement).toBe(control);
  fireEvent.mouseLeave(control);
  await waitFor(() => expect(document.querySelector('.office-reference-pulse')).toBeNull());
  expect(document.activeElement).toBe(control);
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('moves a review into a different worksheet and offscreen row without collapsing its scope', async () => {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  const book: OfficeDocument = {
    documentId: 'review-sheet',
    version: 2,
    digest: 'sheet-2',
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          { sheetId: 's1', name: '首页', rowCount: 2, cells: [] },
          { sheetId: 's2', name: '明细', rowCount: 100, cells: [{ cell: 'B55', value: '10' }] }
        ]
      }
    }
  };
  vi.mocked(invokeOffice).mockResolvedValue(book);
  vi.mocked(listOfficeProposals).mockResolvedValue([
    {
      proposalId: 'sheet-review',
      baseVersion: 2,
      proposalDigest: 'review-digest',
      status: 'pending',
      reviewScopes: [
        {
          documentId: book.documentId,
          version: 2,
          digest: book.digest,
          format: 'xlsx',
          sheetId: 's2',
          range: 'B55:C56'
        }
      ],
      candidate: {
        kind: 'xlsx',
        sheets: [
          { sheetId: 's2', name: '明细', rowCount: 100, cells: [{ cell: 'B55', value: '12' }] }
        ]
      }
    }
  ]);
  let actions: import('./OfficeDocumentEditor').OfficeProposalReviewActions | undefined;
  render(
    <OfficeDocumentEditor
      documentId={book.documentId}
      name="核对.xlsx"
      onClose={() => {}}
      registerProposalReviewActions={(next) => {
        actions = next;
      }}
    />
  );
  await screen.findByRole('textbox', { name: '跳转到单元格' });
  await waitFor(() => expect(actions).toBeDefined());
  act(() => actions!.focus('sheet-review'));
  await waitFor(() =>
    expect((screen.getByRole('textbox', { name: '跳转到单元格' }) as HTMLInputElement).value).toBe(
      'B55:C56'
    )
  );
  expect(document.querySelectorAll('td[data-in-range="true"]')).toHaveLength(4);
  act(() => actions!.navigate('sheet-review', 'cell:s2:B55'));
  await waitFor(() => expect(document.activeElement?.getAttribute('data-focus-cell')).toBe('B55'));
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
  width.mockRestore();
  height.mockRestore();
}, 60_000);

it.each(['resolve', 'reject'])(
  'cancels a pending tab activation without hiding the current document on %s',
  async (completion) => {
    let finish!: (view: OfficeDocument) => void;
    let fail!: (error: Error) => void;
    vi.mocked(invokeOffice).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        })
    );
    const { result } = renderHook(useOfficePreview, { wrapper: OfficePreviewProvider });
    await act(async () => {
      await result.current.openOfficePreview({ documentId: 'current', name: 'current.docx' });
    });
    let pending!: boolean | Promise<boolean>;
    act(() => {
      pending = result.current.openOfficePreview({ attachmentId: 'delayed', name: 'delayed.docx' });
    });
    act(() => result.current.cancelPendingOfficeOpen());
    await act(async () => {
      if (completion === 'resolve') finish(deck);
      else fail(new Error('cancelled request failed'));
      expect(await pending).toBe(false);
    });
    expect(result.current.officeFile?.documentId).toBe('current');
    expect(result.current.officePreviewOpen).toBe(true);
    expect(result.current.officeOpenError).toBe('');
  }
);

function DocumentWithReference({ selection }: { selection: OfficeSelection }) {
  const [request, setRequest] = useState<{ id: string; selection: OfficeSelection }>();
  const references = useMemo(() => [{ selection, annotations: [] }], [selection]);
  const focus = useCallback(
    (selection: OfficeSelection) => setRequest({ id: 'card-click', selection }),
    []
  );
  useOfficeReferenceSettings({ references, onFocus: focus });
  return (
    <OfficeDocumentEditor
      documentId={selection.documentId}
      name={selection.name}
      onClose={() => {}}
      focusRequest={request}
    />
  );
}

it.each(['markdown', 'text', 'code'] as const)(
  'keeps the reference badge, hover and click locator available for %s documents',
  async (format) => {
    vi.mocked(invokeOffice).mockResolvedValue({
      documentId: 'source',
      name: '说明',
      format,
      version: 1,
      digest: 'source',
      result: {
        inspect: {
          kind: format,
          text: '说明正文',
          encoding: 'utf-8',
          characterCount: 4,
          startCharacter: 0,
          nextCharacter: 4,
          lineCount: 1,
          partial: false
        }
      }
    });
    const selection: OfficeSelection = {
      documentId: 'source',
      name: '说明',
      format,
      version: 1,
      digest: 'source',
      label: '原文',
      startCharacter: 1,
      endCharacter: 3
    };
    render(
      <OfficeReferenceSettingsProvider>
        <DocumentWithReference selection={selection} />
      </OfficeReferenceSettingsProvider>
    );
    const input = await screen.findByRole('textbox', { name: '编辑文档原文' });
    const badge = screen.getByRole('button', { name: '查看 1 处引用' });
    expect(badge.closest('footer')?.getAttribute('aria-label')).toBe('文档状态栏');
    fireEvent.click(badge);
    const item = await screen.findByRole('button', { name: '说明 原文' });
    act(() => item.focus());
    await waitFor(() => expect(input.closest('.office-reference-pulse')).toBeTruthy());
    expect(document.activeElement).toBe(item);
    fireEvent.click(item);
    await waitFor(() => expect((input as HTMLTextAreaElement).selectionStart).toBe(1));
    expect((input as HTMLTextAreaElement).selectionEnd).toBe(3);
    expect(document.querySelector('.office-reference-pulse')).toBeNull();
  }
);

it.each(['whole-word', 'sheet-range', 'whole-sheet', 'slide-object', 'whole-slide'] as const)(
  'locates and highlights %s from the shared reference card',
  async (kind) => {
    const isSheet = kind.includes('sheet'),
      isSlide = kind.includes('slide');
    if (isSheet) {
      vi.mocked(invokeOffice).mockResolvedValue({
        documentId: 'book',
        version: 2,
        digest: 'sheet-2',
        format: 'xlsx',
        result: {
          inspect: {
            kind: 'xlsx',
            sheets: [
              { sheetId: 's1', name: '首页', rowCount: 2, cells: [] },
              { sheetId: 's2', name: '明细', rowCount: 100, cells: [{ cell: 'B55', value: '10' }] }
            ]
          }
        }
      });
    } else if (!isSlide) {
      vi.mocked(invokeOffice).mockResolvedValue({
        documentId: 'word',
        version: 2,
        digest: 'word-2',
        format: 'docx',
        result: {
          inspect: { kind: 'docx', blocks: [{ blockId: 'p1', type: 'paragraph', text: '原文' }] }
        }
      });
    }
    const selection: OfficeSelection = {
      documentId: isSheet ? 'book' : isSlide ? 'deck' : 'word',
      version: 2,
      digest: isSheet ? 'sheet-2' : isSlide ? 'sha256:deck' : 'word-2',
      format: isSheet ? 'xlsx' : isSlide ? 'pptx' : 'docx',
      name: '文档',
      label: kind,
      ...(isSheet
        ? { sheetId: 's2', ...(kind === 'sheet-range' ? { range: 'B55:C56' } : {}) }
        : {}),
      ...(isSlide
        ? { slideId: 'slide-2', ...(kind === 'slide-object' ? { elementId: 'title-1' } : {}) }
        : {})
    };
    render(
      <OfficeReferenceSettingsProvider>
        <DocumentWithReference selection={selection} />
      </OfficeReferenceSettingsProvider>
    );
    fireEvent.click(await screen.findByRole('button', { name: '查看 1 处引用' }));
    const item = await screen.findByRole('button', { name: `文档 ${kind}` });
    act(() => item.focus());
    const target =
      kind === 'whole-word'
        ? '.office-word-pages'
        : kind === 'sheet-range'
          ? '[data-focus-cell]'
          : kind === 'whole-sheet'
            ? '.office-grid-table'
            : kind === 'whole-slide'
              ? '.office-ppt-board'
              : '[data-office-element="title-1"]';
    await waitFor(() =>
      expect(document.querySelectorAll(`${target}.office-reference-pulse`)).toHaveLength(
        kind === 'sheet-range' ? 4 : 1
      )
    );
    if (isSheet) expect(document.querySelector('[data-office-sheet="s2"]')).toBeTruthy();
    if (isSlide) expect(document.querySelector('[data-office-slide="slide-2"]')).toBeTruthy();
    expect(document.activeElement).toBe(item);
    fireEvent.click(item);
    await waitFor(() => expect(document.querySelector('.office-reference-pulse')).toBeNull());
    expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
  }
);
