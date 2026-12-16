import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { OfficeSourceEditor } from './OfficeSourceEditor';
import type { OfficeSession } from './useOfficeSession';

vi.mock('@keeco/plugins/documents/client/api/office', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/plugins/documents/client/api/office')>()),
  invokeOffice: vi.fn()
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

afterEach(cleanup);

function view(start: number, text: string, total: number): OfficeDocument {
  return {
    documentId: 'source-1',
    version: 4,
    digest: 'a'.repeat(64),
    name: 'report.md',
    format: 'markdown',
    result: {
      inspect: {
        kind: 'markdown',
        encoding: 'utf-8',
        text,
        startCharacter: start,
        nextCharacter: start + [...text].length,
        characterCount: total,
        lineCount: 2,
        partial: start + [...text].length < total
      }
    }
  };
}

function session(document: OfficeDocument, overrides: Partial<OfficeSession> = {}): OfficeSession {
  return {
    document,
    busy: '',
    conflict: false,
    uncertain: false,
    awaitingRefresh: false,
    dirty: false,
    canUndo: false,
    canRedo: false,
    values: {},
    stage: vi.fn(),
    save: vi.fn(async () => true),
    undo: vi.fn(async () => true),
    redo: vi.fn(async () => true),
    ...overrides
  } as unknown as OfficeSession;
}

it('renders the same HTML draft while retaining the source editor and save owner', async () => {
  const document = {
    ...view(0, '<h1>Original</h1>', 17),
    name: 'page.html',
    format: 'code' as const
  };
  const stage = vi.fn();
  const save = vi.fn(async () => true);
  render(<OfficeSourceEditor session={session(document, { stage, save, dirty: true })} />);
  const editor = await screen.findByRole('textbox', { name: '编辑文档原文' });
  fireEvent.change(editor, { target: { value: '<h1>Draft</h1>' } });
  fireEvent.click(screen.getByRole('button', { name: '渲染网页' }));
  const frame = screen.getByTitle('网页预览：page.html') as HTMLIFrameElement;
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  fireEvent(
    window,
    new MessageEvent('message', { source: frame.contentWindow, data: { type: 'keeco-html-ready' } })
  );
  expect(post).toHaveBeenCalledWith(
    { type: 'keeco-html-source', html: expect.stringContaining('<h1>Draft</h1>') },
    '*'
  );
  expect(screen.getByTitle('网页预览：page.html').getAttribute('sandbox')).toBe('allow-scripts');
  expect(editor.isConnected).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(save).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '编辑源码' }));
  expect(screen.getByRole('textbox', { name: '编辑文档原文' })).toBe(editor);
  expect((editor as HTMLTextAreaElement).value).toBe('<h1>Draft</h1>');
});

it('stages a precise original-source patch while keeping CRLF out of the textarea', async () => {
  const stage = vi.fn();
  const save = vi.fn(async () => true);
  render(<OfficeSourceEditor session={session(view(0, 'one\r\ntwo', 8), { stage, save })} />);
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe('one\ntwo')
  );
  const input = screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: 'one\nthree' } });
  expect(stage).toHaveBeenLastCalledWith(
    'source-window',
    [
      {
        type: 'patchSourceRange',
        startCharacter: 6,
        endCharacter: 8,
        expectedText: 'wo',
        replacement: 'hree'
      }
    ],
    'one\nthree'
  );
  expect(save).not.toHaveBeenCalled();
});

it('keeps a full source editor writable while saving and rebases its newer draft', async () => {
  const first = view(0, 'source', 6);
  const stage = vi.fn();
  const rebaseSource = vi.fn(() => true);
  const { rerender } = render(
    <OfficeSourceEditor session={session(first, { busy: 'transact', stage })} />
  );
  const input = (await screen.findByRole('textbox', {
    name: '编辑文档原文'
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.change(input, { target: { value: 'later' } });
  expect(stage).toHaveBeenLastCalledWith(
    'source-window',
    [
      {
        type: 'patchSourceRange',
        startCharacter: 0,
        endCharacter: 6,
        expectedText: 'source',
        replacement: 'later'
      }
    ],
    'later'
  );

  const second = {
    ...view(0, 'first', 5),
    version: 5,
    digest: 'b'.repeat(64)
  };
  rerender(
    <OfficeSourceEditor
      session={session(second, {
        dirty: true,
        sourceRebasePending: true,
        values: { 'source-window': 'later' },
        rebaseSource
      })}
    />
  );
  await waitFor(() =>
    expect(rebaseSource).toHaveBeenCalledWith(
      5,
      'b'.repeat(64),
      [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 5,
          expectedText: 'first',
          replacement: 'later'
        }
      ],
      'later'
    )
  );
  expect(input.value).toBe('later');
});

it('keeps code-document patching and AI reference ranges when using the Monaco surface', async () => {
  const code = { ...view(0, 'one\r\ntwo', 8), name: 'example.ts', format: 'code' as const };
  const stage = vi.fn();
  const onReference = vi.fn();
  const { rerender } = render(
    <OfficeSourceEditor session={session(code, { stage })} onReference={onReference} />
  );
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe('one\ntwo')
  );
  const input = screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement;
  input.setSelectionRange(4, 7);
  fireEvent.select(input);
  fireEvent.click(screen.getByRole('button', { name: '引用选区' }));
  expect(onReference).toHaveBeenCalledWith({
    startCharacter: 5,
    endCharacter: 8,
    label: '原文选区：two'
  });

  rerender(<OfficeSourceEditor session={session(code, { stage })} />);
  fireEvent.change(input, { target: { value: 'one\nthree' } });
  expect(stage).toHaveBeenLastCalledWith(
    'source-window',
    [
      {
        type: 'patchSourceRange',
        startCharacter: 6,
        endCharacter: 8,
        expectedText: 'wo',
        replacement: 'hree'
      }
    ],
    'one\nthree'
  );
});

it('turns a textarea selection into a source-bound AI reference', async () => {
  const onSelection = vi.fn();
  const onReference = vi.fn();
  render(
    <OfficeSourceEditor
      session={session(view(0, 'one\r\ntwo', 8))}
      onSelection={onSelection}
      onReference={onReference}
    />
  );
  const input = (await screen.findByRole('textbox', {
    name: '编辑文档原文'
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.value).toBe('one\ntwo'));
  input.setSelectionRange(4, 7);
  fireEvent.select(input);
  const selection = { startCharacter: 5, endCharacter: 8, label: '原文选区：two' };
  expect(onSelection).toHaveBeenLastCalledWith(selection);
  fireEvent.click(screen.getByRole('button', { name: '引用选区' }));
  expect(onReference).toHaveBeenCalledWith(selection);
});

it('reviews a source proposal beside the text and locates its exact patch', async () => {
  const onConfirmProposal = vi.fn();
  const onRejectProposal = vi.fn();
  const document = view(0, 'one\r\ntwo', 8);
  const proposal = {
    proposalId: 'proposal-a',
    baseVersion: 4,
    proposalDigest: 'b'.repeat(64),
    status: 'pending' as const,
    candidate: {
      kind: 'markdown' as const,
      commands: [
        {
          type: 'patchSourceRange',
          startCharacter: 5,
          endCharacter: 8,
          expectedText: 'two',
          replacement: 'three'
        }
      ]
    }
  };
  const { rerender } = render(
    <OfficeSourceEditor
      session={session(document)}
      proposal={proposal}
      proposalTotal={1}
      onConfirmProposal={onConfirmProposal}
      onRejectProposal={onRejectProposal}
    />
  );
  const input = (await screen.findByRole('textbox', {
    name: '编辑文档原文'
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.value).toBe('one\ntwo'));
  const review = screen.getByRole('complementary', { name: '原文 AI 修改建议' });
  expect(review.textContent).toContain('two');
  expect(review.textContent).toContain('three');
  fireEvent.click(screen.getByRole('button', { name: '定位第 1 处' }));
  await waitFor(() => expect([input.selectionStart, input.selectionEnd]).toEqual([4, 7]));
  fireEvent.click(screen.getByRole('button', { name: '采纳' }));
  expect(onConfirmProposal).toHaveBeenCalledOnce();
  rerender(
    <OfficeSourceEditor
      session={session(document)}
      proposal={{ ...proposal, baseVersion: 3 }}
      proposalTotal={1}
      onConfirmProposal={onConfirmProposal}
      onRejectProposal={onRejectProposal}
    />
  );
  expect(screen.getByRole('button', { name: '采纳' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
  expect(onRejectProposal).toHaveBeenCalledOnce();
});

it('sends only the selected patch index for partial proposal acceptance', async () => {
  const onConfirmProposal = vi.fn();
  render(
    <OfficeSourceEditor
      session={session(view(0, 'one two', 7))}
      proposal={{
        proposalId: 'proposal-multiple',
        baseVersion: 4,
        proposalDigest: 'b'.repeat(64),
        status: 'pending',
        candidate: {
          kind: 'markdown',
          commands: [
            {
              type: 'patchSourceRange',
              startCharacter: 0,
              endCharacter: 3,
              expectedText: 'one',
              replacement: 'first'
            },
            {
              type: 'patchSourceRange',
              startCharacter: 4,
              endCharacter: 7,
              expectedText: 'two',
              replacement: 'second'
            }
          ]
        }
      }}
      proposalTotal={1}
      onConfirmProposal={onConfirmProposal}
    />
  );
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe('one two')
  );
  expect(document.querySelector('.is-active-source-patch')?.textContent).toContain('one');
  fireEvent.click(screen.getByRole('button', { name: '下一处' }));
  expect(document.querySelector('.is-active-source-patch')?.textContent).toContain('two');
  fireEvent.click(screen.getByRole('button', { name: '仅采纳第 2 处' }));
  expect(onConfirmProposal).toHaveBeenCalledWith([1]);
  fireEvent.click(screen.getByRole('button', { name: '采纳全部' }));
  expect(onConfirmProposal).toHaveBeenLastCalledWith();
});

it('releases the file loading state and keeps the toolbar when the source cannot be read', async () => {
  render(<OfficeSourceEditor session={session(view(1, 'invalid', 8))} />);
  expect(screen.getByRole('status', { name: '正在读取文件…' })).toBeTruthy();
  expect((await screen.findByRole('alert')).textContent).toContain('原文窗口不完整');
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('button', { name: '保存' })).toBeTruthy();
});

it('reads a later source window against the current immutable version', async () => {
  let finish!: (page: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  render(<OfficeSourceEditor session={session(view(0, 'hello', 10))} />);
  const editor = await screen.findByRole('textbox', { name: '编辑文档原文' });
  const next = await screen.findByRole('button', { name: '下一段原文' });
  fireEvent.click(next);
  expect(screen.getByRole('textbox', { name: '编辑文档原文' })).toBe(editor);
  expect((editor as HTMLTextAreaElement).value).toBe('hello');
  expect((editor as HTMLTextAreaElement).readOnly).toBe(true);
  expect(screen.queryByRole('status', { name: '正在读取文件…' })).toBeNull();
  finish(view(5, 'world', 10));
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe('world')
  );
  expect(invokeOffice).toHaveBeenCalledWith('inspect', {
    documentId: 'source-1',
    targetVersion: 4,
    sourceOffset: 5
  });
  fireEvent.click(screen.getByRole('button', { name: '上一段原文' }));
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe('hello')
  );
});

it('opens a distant source window when locating a proposal patch', async () => {
  vi.mocked(invokeOffice).mockResolvedValue(view(20, 'older text', 30));
  render(
    <OfficeSourceEditor
      session={session(view(0, 'first page', 30))}
      proposal={{
        proposalId: 'proposal-distant',
        baseVersion: 4,
        proposalDigest: 'b'.repeat(64),
        status: 'pending',
        candidate: {
          kind: 'markdown',
          commands: [
            {
              type: 'patchSourceRange',
              startCharacter: 20,
              endCharacter: 25,
              expectedText: 'older',
              replacement: 'newer'
            }
          ]
        }
      }}
      proposalTotal={1}
    />
  );
  const input = (await screen.findByRole('textbox', {
    name: '编辑文档原文'
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.value).toBe('first page'));
  fireEvent.click(screen.getByRole('button', { name: '定位第 1 处' }));
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe('older text')
  );
  const locatedInput = screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement;
  expect(invokeOffice).toHaveBeenCalledWith('inspect', {
    documentId: 'source-1',
    targetVersion: 4,
    sourceOffset: 20
  });
  await waitFor(() =>
    expect([locatedInput.selectionStart, locatedInput.selectionEnd]).toEqual([0, 5])
  );
});

it('updates the file editor after shared-session draft undo', async () => {
  const document = view(0, 'original', 8);
  const { rerender } = render(<OfficeSourceEditor session={session(document)} />);
  const input = (await screen.findByRole('textbox', {
    name: '编辑文档原文'
  })) as HTMLTextAreaElement;
  await waitFor(() => expect(input.value).toBe('original'));
  rerender(
    <OfficeSourceEditor
      session={session(document, { dirty: true, values: { 'source-window': 'changed' } })}
    />
  );
  await waitFor(() => expect(input.value).toBe('changed'));
  rerender(<OfficeSourceEditor session={session(document, { values: {} })} />);
  await waitFor(() => expect(input.value).toBe('original'));
});

it('keeps save, undo and redo without filename, statistics or single-window pagination', async () => {
  const save = vi.fn(),
    undo = vi.fn(),
    redo = vi.fn();
  render(
    <OfficeSourceEditor
      session={session(view(0, 'hello', 5), {
        dirty: true,
        canUndo: true,
        canRedo: true,
        save,
        undo,
        redo
      })}
    />
  );
  await waitFor(() =>
    expect(
      (screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value
    ).toBe('hello')
  );
  expect(screen.queryByText('report.md')).toBeNull();
  expect(screen.queryByText('UTF-8')).toBeNull();
  expect(document.querySelector('.office-source-window-status')).toBeNull();
  expect(screen.queryByRole('button', { name: '下一段原文' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  fireEvent.click(screen.getByRole('button', { name: '重做' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(undo).toHaveBeenCalledOnce();
  expect(redo).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
});

it('keeps the same editor mounted when a save advances the document version', async () => {
  const original = view(0, 'text', 4);
  const { rerender } = render(<OfficeSourceEditor session={session(original)} />);
  const input = await screen.findByRole('textbox', { name: '编辑文档原文' });
  rerender(
    <OfficeSourceEditor session={session({ ...original, version: 5, digest: 'new-digest' })} />
  );
  await waitFor(() => expect(screen.getByRole('textbox', { name: '编辑文档原文' })).toBe(input));
});

it('reveals cited HTML source while previewing the page without overwriting the draft', async () => {
  const source = {
    ...view(0, '<h1>Original</h1>', 17),
    name: 'page.html',
    format: 'code' as const
  };
  const state = session(source);
  const mounted = render(<OfficeSourceEditor session={state} />);
  await screen.findByRole('textbox', { name: '编辑文档原文' });
  fireEvent.click(screen.getByRole('button', { name: '渲染网页' }));
  expect(screen.queryByRole('textbox', { name: '编辑文档原文' })).toBeNull();
  mounted.rerender(
    <OfficeSourceEditor
      session={state}
      focusRequest={{
        id: 'hover-source',
        preview: true,
        selection: {
          documentId: source.documentId,
          version: source.version,
          digest: source.digest,
          format: 'code',
          name: 'page.html',
          label: '原文',
          startCharacter: 4,
          endCharacter: 12
        }
      }}
    />
  );
  expect(await screen.findByRole('textbox', { name: '编辑文档原文' })).toBeTruthy();
  expect((screen.getByRole('textbox', { name: '编辑文档原文' }) as HTMLTextAreaElement).value).toBe(
    '<h1>Original</h1>'
  );
  expect(state.stage).not.toHaveBeenCalled();
});
