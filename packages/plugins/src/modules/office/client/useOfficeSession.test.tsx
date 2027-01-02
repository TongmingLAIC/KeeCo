import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import {
  downloadOfficeAttachment,
  invokeOffice,
  listOfficeProposals
} from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { useOfficeSession } from './useOfficeSession';
import { useEffect, type ReactNode } from 'react';
import { OfficeWritingFeedbackProvider, usePublishOfficeWriters } from './OfficeWritingFeedback';
import { EditorDraftScope, editorDraftKey } from '@keeco/shared/pluginUI/editorDraftStorage';
import { pptTextCommands } from './officeTextEdit';
import { FileEditingProvider } from '@keeco/components/advanced/FileEditingState';
import type { EditorScopeContinuation } from '@keeco/shared/pluginUI/editorDraftStorage';

const confirmClose = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@keeco/components/basic', async (original) => {
  const actual = await original<typeof import('@keeco/components/basic')>();
  return {
    ...actual,
    App: { ...actual.App, useApp: () => ({ modal: { confirm: confirmClose } }) }
  };
});

vi.mock('@keeco/plugins/documents/client/api/office', () => ({
  invokeOffice: vi.fn(),
  isSourceDocumentFormat: (format?: string) => ['markdown', 'text', 'code'].includes(format ?? ''),
  fetchOfficeCapabilities: vi.fn(async () => ({})),
  listOfficeProposals: vi.fn(),
  downloadOfficeAttachment: vi.fn()
}));
const version = (number: number): OfficeDocument => ({
  documentId: 'doc',
  version: number,
  digest: String(number).repeat(64),
  format: 'docx',
  result: {
    inspect: { kind: 'docx', blocks: [{ blockId: 'p1', type: 'paragraph', text: '源内容' }] }
  }
});
const sourceVersion = (number: number): OfficeDocument => ({
  documentId: 'doc',
  version: number,
  digest: String(number).repeat(64),
  format: 'markdown',
  name: 'draft.md',
  result: {
    inspect: {
      kind: 'markdown',
      text: 'source',
      startCharacter: 0,
      nextCharacter: 6,
      characterCount: 6,
      lineCount: 1
    }
  }
});
const sheetVersion = (number: number): OfficeDocument => ({
  documentId: 'doc',
  version: number,
  digest: String(number).repeat(64),
  format: 'xlsx',
  result: {
    inspect: {
      kind: 'xlsx',
      sheets: [
        { sheetId: 'sheet-1', name: '明细', rowCount: 1, cells: [{ cell: 'A1', value: '旧值' }] }
      ]
    }
  }
});
const pptVersion = (number: number, text: string): OfficeDocument => ({
  documentId: 'doc',
  version: number,
  digest: String(number).repeat(64),
  format: 'pptx',
  result: {
    inspect: {
      kind: 'pptx',
      slides: [
        {
          slideId: 'slide-1',
          elements: [
            {
              elementId: 'body',
              kind: 'shape',
              name: '正文',
              capability: 'editableVerified',
              text,
              paragraphs: [{ paragraphId: 'paragraph-1', text }]
            }
          ]
        }
      ]
    }
  }
});
let latest: OfficeDocument;
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  confirmClose.mockResolvedValue(true);
  latest = version(4);
  vi.mocked(listOfficeProposals).mockResolvedValue([]);
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'open' ? version(1) : latest
  );
});
afterEach(cleanup);

async function openWritingDocument() {
  const format = latest.format!;
  const name = `稿件.${format}`;
  const { result, rerender } = renderHook(
    ({ documentId }) => {
      const publish = usePublishOfficeWriters();
      useEffect(() => {
        publish?.([{ documentId: 'doc', name, format, runId: 'run', version: 4 }]);
      }, [publish]);
      return useOfficeSession({ documentId, name });
    },
    {
      initialProps: { documentId: 'doc' },
      wrapper: ({ children }) => (
        <OfficeWritingFeedbackProvider scope="session" runId="run">
          <div data-office-document-id="doc">{children}</div>
        </OfficeWritingFeedbackProvider>
      )
    }
  );
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  const type = (text: string) =>
    act(() =>
      result.current.stage('block:p1', [{ type: 'setTextBody', blockId: 'p1', text }], text)
    );
  return { result, type, rerender };
}

function writingVersion(format: 'xlsx' | 'pptx', revision: number, value = '原文') {
  const view = format === 'xlsx' ? sheetVersion(revision) : pptVersion(revision, value);
  const sheet = view.result!.inspect!.sheets?.[0];
  if (sheet) {
    sheet.cells[0] = value.startsWith('=')
      ? { cell: 'A1', value: '2', formula: value.slice(1) }
      : { cell: 'A1', value };
    sheet.cells.push({ cell: 'B1', value: String(revision) });
  }
  const slides = view.result!.inspect!.slides;
  if (slides) {
    const other = { ...slides[0]!.elements[0]!, elementId: 'other', text: String(revision) };
    slides[0]!.elements.push(other);
    if (revision > 4)
      slides.push({ slideId: 'new-page', elements: [{ ...other, elementId: 'title' }] });
  }
  view.result!.replaySafeAfter = 4;
  return view;
}

async function coedit(format: 'xlsx' | 'pptx') {
  latest = writingVersion(format, 4);
  const { result } = await openWritingDocument();
  const key = format === 'xlsx' ? 'cell:sheet-1:A1' : 'text:body';
  const type = (value: string) =>
    act(() => {
      const element = result.current.document?.result?.inspect?.slides?.[0]?.elements[0];
      result.current.stage(
        key,
        element
          ? pptTextCommands(element, value)
          : [
              value.startsWith('=')
                ? {
                    type: 'setCellFormula',
                    sheetId: 'sheet-1',
                    cell: 'A1',
                    formula: value.slice(1)
                  }
                : { type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value }
            ],
        value
      );
    });
  return { result, type, key };
}

const writes = () => vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact');
const staleSave = () =>
  vi
    .mocked(invokeOffice)
    .mockRejectedValueOnce(new ApiError(409, 'conflict', { code: 'version_conflict' }));

it.each(['xlsx', 'pptx'] as const)(
  'autosaves %s typing through independent updates and honors the toolbar switch',
  async (format) => {
    const { result, type, key } = await coedit(format);
    const value = format === 'xlsx' ? '=1+1' : '我的标题';
    vi.useFakeTimers();
    const pass = async () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
    try {
      act(() => result.current.setAutoSave(false));
      type(value);
      latest = writingVersion(format, 5);
      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.document?.version).toBe(5);
      if (format === 'pptx')
        expect(result.current.document?.result?.inspect?.slides).toHaveLength(2);
      expect(result.current.values[key]).toBe(value);
      await pass();
      expect(writes()).toHaveLength(0);
      const editor = document.querySelector('[data-office-document-id="doc"]')!;
      const input = document.createElement('input');
      editor.append(input);
      if (format === 'xlsx') editor.className = 'office-formula-bar';
      act(() => {
        input.focus();
        input.dispatchEvent(new Event('compositionstart'));
        result.current.setAutoSave(true);
      });
      await pass();
      expect(writes()).toHaveLength(0);
      act(() => {
        input.dispatchEvent(new Event('compositionend'));
      });
      vi.mocked(invokeOffice).mockResolvedValue(writingVersion(format, 6, value));
      await pass();
      if (format === 'xlsx') {
        expect(writes()).toHaveLength(0);
        input.blur();
        await pass();
      }
      expect(writes()).toHaveLength(1);
      expect(writes()[0]![1]).toMatchObject({
        baseVersion: 5,
        baseDigest: latest.digest,
        commands: [
          expect.objectContaining(
            format === 'xlsx'
              ? { type: 'setCellFormula', cell: 'A1', formula: '1+1' }
              : { type: 'replaceTextRange', elementId: 'body', text: value }
          )
        ]
      });
      expect(result.current.dirty).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  }
);

it.each(['xlsx', 'pptx'] as const)(
  'rebases %s typing during a save against its exact receipt',
  async (format) => {
    const { result, type, key } = await coedit(format);
    const saved = format === 'xlsx' ? '=1+1' : '已提交';
    type(saved);
    const receipt = writingVersion(format, 5, saved);
    latest = writingVersion(format, 6, saved);
    latest.result!.replaySafeAfter = 5;
    let finish!: () => void;
    vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
      if (operation === 'transact') {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return receipt;
      }
      return input?.targetVersion === 5 ? receipt : latest;
    });
    let save!: Promise<boolean>;
    act(() => {
      save = result.current.save();
    });
    type(format === 'xlsx' ? '新值' : '原文');
    await act(async () => {
      finish();
      await save;
    });
    expect(result.current.document?.version).toBe(6);
    expect(result.current.dirty).toBe(true);
    expect(result.current.conflict).toBe(false);
    expect(result.current.staged[key]).toEqual(
      format === 'xlsx'
        ? [
            { type: 'setRangeValues', sheetId: 'sheet-1', range: 'A1', values: [[null]] },
            { type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: '新值' }
          ]
        : pptTextCommands(receipt.result!.inspect!.slides![0]!.elements[0]!, '原文')
    );
  }
);

it.each(['xlsx', 'pptx'] as const)(
  'retries a stale %s transaction only on a confirmed safe revision',
  async (format) => {
    const { result, type } = await coedit(format);
    type('我的修改');
    latest = writingVersion(format, 5);
    staleSave().mockImplementation(async (operation) => {
      if (operation === 'transact') latest = writingVersion(format, 6, '我的修改');
      return latest;
    });
    await act(async () => {
      expect(await result.current.save()).toBe(true);
    });
    expect(writes()).toHaveLength(2);
    expect(writes()[1]![1]).toMatchObject({ baseVersion: 5, commands: writes()[0]![1].commands });
    expect(writes()[1]![2]).not.toEqual(writes()[0]![2]);
  }
);

it.each([
  ['xlsx', 'unverified'],
  ['xlsx', 'moved'],
  ['xlsx', 'changed'],
  ['pptx', 'unverified'],
  ['pptx', 'moved'],
  ['pptx', 'changed'],
  ['pptx', 'deleted'],
  ['pptx', 'reordered']
] as const)('keeps the %s draft if its target is %s', async (format, situation) => {
  const { result, type, key } = await coedit(format);
  type('保留草稿');
  latest = writingVersion(format, 5, situation === 'changed' ? '智能体的修改' : '原文');
  if (situation === 'unverified') delete latest.result!.replaySafeAfter;
  if (situation === 'moved') {
    if (format === 'xlsx') latest.result!.replaySafeAfter = 5;
    else latest.result!.inspect!.slides![0]!.elements.reverse();
  }
  if (situation === 'reordered') latest.result!.inspect!.slides!.reverse();
  if (situation === 'deleted') latest.result!.inspect!.slides![0]!.elements.shift();
  staleSave();
  await act(async () => {
    expect(await result.current.save()).toBe(false);
  });
  expect(result.current.conflict).toBe(true);
  if (situation === 'changed') expect(result.current.error).toContain('智能体的修改');
  await act(async () => {
    await result.current.keepDraft();
  });
  expect(result.current.conflict).toBe(situation !== 'changed');
  expect(result.current.values[key]).toBe('保留草稿');
  expect(writes()).toHaveLength(1);
});

it('keeps typing on the same paragraph when the agent inserts a paragraph above it', async () => {
  const { result, type } = await openWritingDocument();
  vi.useFakeTimers();
  try {
    const editor = document.querySelector('[data-office-document-id="doc"]')!;
    act(() => {
      editor.dispatchEvent(new Event('compositionstart'));
    });
    type('草');
    latest = version(5);
    latest.result!.inspect!.blocks!.unshift({ type: 'paragraph', blockId: 'p2', text: '新段落' });
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('office-document-updated', { detail: { documentId: 'doc', version: 5 } })
      );
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(result.current.values['block:p1']).toBe('草');
    expect(result.current.document?.version).toBe(4);
    expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
    await act(async () => {
      editor.dispatchEvent(new Event('compositionend'));
    });
    expect(result.current.document?.result?.inspect?.blocks?.[0]?.text).toBe('新段落');
    type('草稿');
    const saved = version(6);
    saved.result!.inspect!.blocks!.unshift({ type: 'paragraph', blockId: 'p2', text: '新段落' });
    saved.result!.inspect!.blocks![1]!.text = '草稿';
    vi.mocked(invokeOffice).mockResolvedValue(saved);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toEqual([
      [
        'transact',
        {
          documentId: 'doc',
          baseVersion: 5,
          baseDigest: latest.digest,
          commands: [{ type: 'setTextBody', blockId: 'p1', text: '草稿' }]
        },
        expect.any(String)
      ]
    ]);
    expect(result.current.dirty).toBe(false);
    expect(result.current.document?.version).toBe(6);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['refresh', 'stale save'])(
  'merges disjoint edits in one Word paragraph on %s',
  async (mode) => {
    const paragraph = (revision: number, text: string) => {
      const view = version(revision);
      view.result!.inspect!.blocks![0] = {
        blockId: 'p1',
        type: 'paragraph',
        editable: true,
        text,
        runs: [{ text, format: {} }]
      };
      return view;
    };
    latest = paragraph(4, '去年产量为十吨，销往北京。');
    const { result, type } = await openWritingDocument();
    type('今年产量为十吨，销往北京。');
    latest = paragraph(5, '去年产量为十吨，销往上海。');
    const expected = '今年产量为十吨，销往上海。';
    if (mode === 'refresh') {
      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.values['block:p1']).toBe(expected);
      expect(result.current.conflict).toBe(false);
    } else {
      vi.mocked(invokeOffice).mockRejectedValueOnce(
        new ApiError(409, 'conflict', { code: 'version_conflict' })
      );
    }
    vi.mocked(invokeOffice).mockImplementation(async (operation) => {
      if (operation === 'transact') latest = paragraph(6, expected);
      return latest;
    });
    await act(async () => {
      expect(await result.current.save()).toBe(true);
    });
    const writes = vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact');
    expect(writes).toHaveLength(mode === 'refresh' ? 1 : 2);
    if (mode === 'stale save') expect(writes[1]![2]).not.toEqual(writes[0]![2]);
    expect(writes.at(-1)?.[1]).toMatchObject({
      baseVersion: 5,
      baseDigest: version(5).digest,
      commands: [{ type: 'setTextBody', blockId: 'p1', text: expected }]
    });
    expect(result.current.values['block:p1']).toBeUndefined();
  }
);

it('ignores a late Word receipt after switching to a different document', async () => {
  const { result, type, rerender } = await openWritingDocument();
  type('第一份稿件的修改');
  let finish!: () => void;
  vi.mocked(invokeOffice).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return version(5);
  });
  let save!: Promise<boolean>;
  act(() => {
    save = result.current.save();
  });
  latest = { ...version(1), documentId: 'other' };
  rerender({ documentId: 'other' });
  await waitFor(() => expect(result.current.document?.documentId).toBe('other'));
  type('新文档的草稿');
  await act(async () => {
    finish();
    expect(await save).toBe(false);
  });
  expect(result.current.document?.documentId).toBe('other');
  expect(result.current.values['block:p1']).toBe('新文档的草稿');
  expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(1);
});

it.each(['a changed paragraph', 'a foreign document'])(
  'does not replay the draft over %s',
  async (reason) => {
    const { result, type } = await openWritingDocument();
    type('保留这段');
    latest = version(5);
    if (reason === 'a changed paragraph') latest.result!.inspect!.blocks![0]!.text = '同段新内容';
    else latest.documentId = 'other';
    vi.mocked(invokeOffice).mockRejectedValueOnce(
      new ApiError(409, 'conflict', { code: 'version_conflict' })
    );
    await act(async () => {
      expect(await result.current.save()).toBe(false);
    });
    expect(result.current.conflict).toBe(true);
    if (reason === 'a changed paragraph') expect(result.current.error).toContain('同段新内容');
    expect(result.current.document?.documentId).toBe('doc');
    expect(result.current.document?.version).toBe(4);
    expect(result.current.values['block:p1']).toBe('保留这段');
    expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(1);
  }
);

it('does not reattach a Word draft to a replacement paragraph with the same text', async () => {
  const { result, type } = await openWritingDocument();
  type('保留这段');
  latest = version(5);
  latest.result!.inspect!.blocks![0]!.blockId = 'p2';
  await act(async () => {
    await result.current.refresh();
  });
  await act(async () => {
    await result.current.keepDraft();
  });
  expect(result.current.error).toContain('原第 1 段已删除');
  expect(result.current.conflict).toBe(true);
  expect(result.current.document?.version).toBe(4);
  expect(result.current.values['block:p1']).toBe('保留这段');
  expect(await result.current.save()).toBe(false);
});

it.each([false, true])(
  'preserves typing across a Word receipt and newer conflicting text (lost inspect: %s)',
  async (lostInspect) => {
    const { result, type } = await openWritingDocument();
    type('已保存的稿件');
    const receipt = version(5);
    receipt.result!.inspect!.blocks![0]!.text = '已保存的稿件';
    latest = version(6);
    latest.result!.inspect!.blocks![0]!.text = '智能体又改了同段';
    let finish!: () => void;
    vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
      if (operation === 'transact') {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return receipt;
      }
      if (lostInspect) throw new Error('offline');
      return input?.targetVersion === 5 ? receipt : latest;
    });
    let save!: Promise<boolean>;
    act(() => {
      save = result.current.save();
    });
    type('未保存的后续修改');
    await act(async () => {
      finish();
      await save;
    });
    if (lostInspect) {
      expect(result.current.awaitingRefresh).toBe(true);
      lostInspect = false;
      await act(async () => {
        await result.current.discard();
      });
    }
    expect(result.current.conflict).toBe(true);
    expect(result.current.error).toContain('智能体又改了同段');
    await act(async () => {
      await result.current.keepDraft();
    });
    expect(result.current.conflict).toBe(false);
    expect(result.current.error).toContain('手动保存会用草稿替换');
    expect(result.current.error).toContain('智能体又改了同段');
    expect(result.current.values['block:p1']).toBe('未保存的后续修改');
    expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(1);
  }
);

it('reports refresh failures without losing drafts and clears the warning after a safe retry', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '我的草稿' }],
      '我的草稿'
    )
  );
  vi.mocked(invokeOffice).mockRejectedValue(new Error('offline'));
  await act(async () => {
    await result.current.refresh().catch(() => undefined);
  });
  expect(result.current.refreshError).toContain('无法检查文档更新');
  expect(result.current.values['block:p1']).toBe('我的草稿');
  expect(result.current.document?.version).toBe(4);
  vi.mocked(invokeOffice).mockResolvedValue(version(5));
  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.refreshError).toBe('');
  expect(result.current.conflict).toBe(true);
  expect(result.current.document?.version).toBe(4);
  expect(result.current.values['block:p1']).toBe('我的草稿');
});

it('retains styled typing and its visible value when the previous revision finishes saving', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '输入.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '源内容稿' }],
      '源内容稿'
    )
  );
  let finish!: () => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact')
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    return version(5);
  });
  let save!: Promise<boolean>;
  act(() => {
    save = result.current.run('transact');
  });
  const commands = [
    { type: 'setTextBody', blockId: 'p1', text: '源内容稿新' },
    { type: 'setRunStyle', blockId: 'p1', start: 4, count: 1, bold: true }
  ];
  act(() => result.current.stage('word-typing:p1:1', commands, { 'block:p1': '源内容稿新' }));
  await act(async () => {
    finish();
    await save;
  });
  expect(result.current.staged['word-typing:p1:1']).toEqual(commands);
  expect(result.current.values['block:p1']).toBe('源内容稿新');
  expect(result.current.dirty).toBe(true);
});

it('keeps Word text and range styles in gesture order through undo, redo and saving', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'sample.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  const first = { type: 'setTextBody', blockId: 'p1', text: '源内容重点' };
  const style = { type: 'setRunStyle', blockId: 'p1', start: 3, count: 2, bold: true };
  const second = { ...first, text: '源内容新增重点' };
  act(() => result.current.stage('block:p1', [first], first.text));
  act(() => result.current.stage('run:p1:3:2:bold', [style]));
  act(() => result.current.stage('block:p1', [second], second.text));
  expect(Object.values(result.current.staged).flat()).toEqual([first, style, second]);
  await act(async () => {
    await result.current.undo();
  });
  expect(Object.values(result.current.staged).flat()).toEqual([first, style]);
  expect(result.current.values['block:p1']).toBe(first.text);
  await act(async () => {
    await result.current.redo();
  });
  expect(Object.values(result.current.staged).flat()).toEqual([first, style, second]);
  await act(async () => {
    await result.current.run('transact');
  });
  expect(
    vi.mocked(invokeOffice).mock.calls.find(([operation]) => operation === 'transact')?.[1]
  ).toMatchObject({ commands: [first, style, second] });
});

it('keeps newly typed Word ranges in order while an earlier save is pending', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'sample.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '源内容第一稿' }],
      '源内容第一稿'
    )
  );
  let finish!: () => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact')
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    return version(5);
  });
  let save!: Promise<boolean>;
  act(() => {
    save = result.current.run('transact');
  });
  const first = { type: 'setTextBody', blockId: 'p1', text: '源内容第一稿续写' };
  const style = { type: 'setRunStyle', blockId: 'p1', start: 6, count: 2, italic: true };
  const second = { ...first, text: '源内容第一稿再续写' };
  act(() => result.current.stage('block:p1', [first], first.text));
  act(() => result.current.stage('run:p1:6:2:italic', [style]));
  act(() => result.current.stage('block:p1', [second], second.text));
  await act(async () => {
    finish();
    await save;
  });
  expect(Object.values(result.current.staged).flat()).toEqual([first, style, second]);
  expect(result.current.values['block:p1']).toBe(second.text);
  expect(result.current.dirty).toBe(true);
});

it('explains conflicting document identities without silently opening or merging either saved document', async () => {
  vi.mocked(invokeOffice).mockRejectedValue(
    new ApiError(409, 'Conflict', { code: 'identity_conflict' })
  );
  const { result } = renderHook(() =>
    useOfficeSession({ attachmentId: 'attachment', name: '文档.docx' })
  );
  await waitFor(() => expect(result.current.error).toContain('所有内容均已保留'));
  expect(result.current.document).toBeUndefined();
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('returns the actual accepted version when stabilizing a human draft for an Agent reference', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'sample.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '刚才人工输入' }],
      '刚才人工输入'
    )
  );
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') latest = version(5);
    return latest;
  });
  let baseline: OfficeDocument | undefined;
  await act(async () => {
    baseline = await result.current.prepareAgentReference();
  });
  expect(baseline).toMatchObject({ version: 5, digest: '5'.repeat(64) });
  expect(result.current.dirty).toBe(false);
});

it('clears abandoned drafts in a retained session and keeps them when closing is cancelled', async () => {
  latest = sourceVersion(4);
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'page.html' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'source-window',
      [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 6,
          expectedText: 'source',
          replacement: 'draft'
        }
      ],
      'draft'
    )
  );
  confirmClose.mockResolvedValueOnce(false);
  await act(async () => expect(await result.current.canLeave()).toBe(false));
  expect(result.current.dirty).toBe(true);
  expect(result.current.values['source-window']).toBe('draft');
  await act(async () => expect(await result.current.canLeave()).toBe(true));
  expect(result.current.dirty).toBe(false);
  expect(result.current.values).toEqual({});
  expect(result.current.document?.result?.inspect?.text).toBe('source');
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'transact')).toBe(
    false
  );
});

it('keeps typing responsive during a DOCX save and commits the newer text afterward', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '第一稿' }],
      '第一稿'
    )
  );
  let finishFirstSave!: (view: OfficeDocument) => void;
  const firstMutation = new Promise<OfficeDocument>((resolve) => {
    finishFirstSave = resolve;
  });
  let mutationCount = 0;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      if (++mutationCount === 1) return firstMutation;
      latest = version(6);
    }
    return latest;
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.save();
  });
  expect(result.current.busy).toBe('transact');

  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '第一稿，继续写' }],
      '第一稿，继续写'
    )
  );
  expect(result.current.values['block:p1']).toBe('第一稿，继续写');
  latest = version(5);
  await act(async () => {
    finishFirstSave(version(5));
    expect(await firstSave).toBe(true);
  });
  expect(result.current.document?.version).toBe(5);
  expect(result.current.values['block:p1']).toBe('第一稿，继续写');
  expect(result.current.dirty).toBe(true);

  await act(async () => {
    expect(await result.current.save()).toBe(true);
  });
  const writes = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([operation]) => operation === 'transact');
  expect(writes).toHaveLength(2);
  expect(writes[1]?.[1]).toEqual(
    expect.objectContaining({
      commands: [{ type: 'setTextBody', blockId: 'p1', text: '第一稿，继续写' }]
    })
  );
  expect(result.current.dirty).toBe(false);
});

it('does not discard a DOCX edit that returns to the old text while saving', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '临时文字' }],
      '临时文字'
    )
  );
  let finishSave!: (view: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact')
      return new Promise<OfficeDocument>((resolve) => {
        finishSave = resolve;
      });
    return latest;
  });
  let save!: Promise<boolean>;
  act(() => {
    save = result.current.save();
  });
  act(() => result.current.stage('block:p1', [], '源内容'));
  latest = version(5);
  await act(async () => {
    finishSave(version(5));
    await save;
  });
  expect(result.current.values['block:p1']).toBe('源内容');
  expect(result.current.staged['block:p1']).toEqual([
    { type: 'setTextBody', blockId: 'p1', text: '源内容' }
  ]);
  expect(result.current.dirty).toBe(true);
});

it('retains an image-adjacent text region that returns to its baseline while its previous value is saving', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '图文.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'word-segment:p1:1',
      [{ type: 'setTextSegment', blockId: 'p1', segmentIndex: 1, text: '临时图后' }],
      '临时图后'
    )
  );
  let finishSave!: (view: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'transact'
      ? new Promise<OfficeDocument>((resolve) => {
          finishSave = resolve;
        })
      : latest
  );
  let save!: Promise<boolean>;
  act(() => {
    save = result.current.save();
  });
  act(() => result.current.stage('word-segment:p1:1', [], '原图后文字'));
  latest = version(5);
  await act(async () => {
    finishSave(latest);
    await save;
  });
  expect(result.current.staged['word-segment:p1:1']).toEqual([
    { type: 'setTextSegment', blockId: 'p1', segmentIndex: 1, text: '原图后文字' }
  ]);
  expect(result.current.values['word-segment:p1:1']).toBe('原图后文字');
  expect(result.current.dirty).toBe(true);
});

it('retains text typed during an uncertain save when retrying the same receipt', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '第一稿' }],
      '第一稿'
    )
  );
  let failFirstSave!: (reason: Error) => void;
  const firstAttempt = new Promise<OfficeDocument>((_resolve, reject) => {
    failFirstSave = reject;
  });
  let attempts = 0;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      if (++attempts === 1) return firstAttempt;
      if (attempts === 2) throw new TypeError('response lost again');
      latest = version(5);
    }
    return latest;
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.save();
  });
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '第一稿，后来又写' }],
      '第一稿，后来又写'
    )
  );
  await act(async () => {
    failFirstSave(new TypeError('response lost'));
    expect(await firstSave).toBe(false);
  });
  expect(result.current.uncertain).toBe(true);
  await act(async () => {
    expect(await result.current.retryPending()).toBe(true);
  });
  expect(result.current.document?.version).toBe(5);
  expect(result.current.values['block:p1']).toBe('第一稿，后来又写');
  expect(result.current.dirty).toBe(true);
});

it('keeps spreadsheet cell changes queued while the previous revision saves', async () => {
  latest = sheetVersion(4);
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '明细.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'cell:sheet-1:A1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: '第一笔' }],
      '第一笔'
    )
  );
  let finishFirstSave!: (view: OfficeDocument) => void;
  const firstMutation = new Promise<OfficeDocument>((resolve) => {
    finishFirstSave = resolve;
  });
  let writes = 0;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      if (++writes === 1) return firstMutation;
      latest = sheetVersion(6);
    }
    return latest;
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.save();
  });
  act(() =>
    result.current.stage(
      'cell:sheet-1:A1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: '第二笔' }],
      '第二笔'
    )
  );
  latest = sheetVersion(5);
  await act(async () => {
    finishFirstSave(sheetVersion(5));
    await firstSave;
  });
  expect(result.current.document?.version).toBe(5);
  expect(result.current.values['cell:sheet-1:A1']).toBe('第二笔');
  expect(result.current.dirty).toBe(true);
  await act(async () => {
    expect(await result.current.save()).toBe(true);
  });
  expect(
    vi.mocked(invokeOffice).mock.calls.filter(([operation]) => operation === 'transact')[1]?.[1]
  ).toEqual(
    expect.objectContaining({
      commands: [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: '第二笔' }]
    })
  );
});

it('rebases source text typed during save before allowing another patch', async () => {
  latest = sourceVersion(4);
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.md' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'source-window',
      [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 6,
          expectedText: 'source',
          replacement: 'first'
        }
      ],
      'first'
    )
  );
  let finishFirstSave!: (view: OfficeDocument) => void;
  const firstMutation = new Promise<OfficeDocument>((resolve) => {
    finishFirstSave = resolve;
  });
  let writes = 0;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      if (++writes === 1) return firstMutation;
      latest = sourceVersion(6);
    }
    return latest;
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.save();
  });
  act(() =>
    result.current.stage(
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
    )
  );
  latest = {
    ...sourceVersion(5),
    result: {
      inspect: {
        ...sourceVersion(5).result!.inspect!,
        text: 'first',
        nextCharacter: 5,
        characterCount: 5
      }
    }
  };
  await act(async () => {
    finishFirstSave(sourceVersion(5));
    await firstSave;
  });
  expect(result.current.sourceRebasePending).toBe(true);
  expect(result.current.dirty).toBe(true);
  await act(async () => {
    expect(await result.current.save()).toBe(false);
  });
  expect(writes).toBe(1);
  act(() => {
    expect(
      result.current.rebaseSource(
        5,
        '5'.repeat(64),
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
    ).toBe(true);
  });
  expect(result.current.sourceRebasePending).toBe(false);
  await act(async () => {
    expect(await result.current.save()).toBe(true);
  });
  expect(
    vi.mocked(invokeOffice).mock.calls.filter(([operation]) => operation === 'transact')[1]?.[1]
  ).toEqual(
    expect.objectContaining({
      baseVersion: 5,
      baseDigest: '5'.repeat(64),
      commands: [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 5,
          expectedText: 'first',
          replacement: 'later'
        }
      ]
    })
  );
});

it('releases both polling reads on hide and unmount and resumes without stale results', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  let finish!: (view: OfficeDocument) => void;
  const pendingView = new Promise<OfficeDocument>((resolve) => {
    finish = resolve;
  });
  vi.mocked(invokeOffice).mockResolvedValueOnce(latest).mockReturnValueOnce(pendingView);
  vi.mocked(listOfficeProposals).mockImplementation(() => new Promise(() => {}));
  const { result, unmount } = renderHook(() =>
    useOfficeSession({ documentId: 'doc', name: '稿件.docx' })
  );
  try {
    await waitFor(() => expect(result.current.refreshing).toBe(true));
    const inspect = vi.mocked(invokeOffice).mock.calls[1]![3];
    const proposals = vi.mocked(listOfficeProposals).mock.calls[0]![1];
    visibility.mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(inspect?.aborted).toBe(true);
    expect(proposals?.aborted).toBe(true);
    expect(result.current.refreshing).toBe(false);
    expect(result.current.refreshError).toBe('');

    latest = version(5);
    visibility.mockReturnValue('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current.document?.version).toBe(5);
    await act(async () => finish(version(6)));
    expect(result.current.document?.version).toBe(5);
    const pending = vi.mocked(listOfficeProposals).mock.calls.at(-1)![1];
    expect(pending?.aborted).toBe(false);
    unmount();
    expect(pending?.aborted).toBe(true);
  } finally {
    visibility.mockRestore();
  }
});

it('bounds stalled polling reads even when the transport ignores abort and polls again', async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(invokeOffice)
      .mockResolvedValueOnce(latest)
      .mockImplementationOnce(() => new Promise(() => {}));
    vi.mocked(listOfficeProposals).mockImplementationOnce(() => new Promise(() => {}));
    const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.document?.version).toBe(4);
    const inspect = vi.mocked(invokeOffice).mock.calls[1]![3];
    const proposals = vi.mocked(listOfficeProposals).mock.calls[0]![1];
    latest = version(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });
    expect(inspect?.aborted).toBe(true);
    expect(proposals?.aborted).toBe(true);
    expect(result.current.document?.version).toBe(5);
    expect(result.current.refreshError).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it('refreshes a collaborated document immediately even when proposal listing fails', async () => {
  vi.mocked(listOfficeProposals).mockRejectedValue(new Error('proposal service unavailable'));
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  latest = version(5);

  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('office-document-updated', {
        detail: { documentId: 'doc', version: 5 }
      })
    );
  });

  await waitFor(() => expect(result.current.document?.version).toBe(5));
  expect(result.current.dirty).toBe(false);
  expect(result.current.error).toBe('');
});

it('pins a staged source patch to its original version after a concurrent refresh', async () => {
  latest = sourceVersion(4);
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'draft.md' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'source-window',
      [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 6,
          expectedText: 'source',
          replacement: 'revised'
        }
      ],
      'revised'
    )
  );
  latest = sourceVersion(5);
  await act(async () => {
    await result.current.refresh();
  });
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') throw new ApiError(409, 'conflict');
    return latest;
  });
  await act(async () => {
    await result.current.save();
  });
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
  expect(result.current.document?.version).toBe(4);
  expect(result.current.conflict).toBe(true);
  expect(result.current.values['source-window']).toBe('revised');
});

it.each(['docx', 'xlsx', 'pptx'] as const)(
  'saves dirty %s content with its inspected baseline before exporting',
  async (format) => {
    const view = (number: number) =>
      format === 'xlsx'
        ? sheetVersion(number)
        : format === 'pptx'
          ? pptVersion(number, '演示内容')
          : version(number);
    latest = view(4);
    const { result } = renderHook(() =>
      useOfficeSession({ attachmentId: 'original', name: '原件.docx' })
    );
    await waitFor(() => expect(result.current.document?.version).toBe(4));
    act(() =>
      result.current.stage(
        'p1',
        [{ type: 'setTextBody', blockId: 'p1', text: '人工内容' }],
        '人工内容'
      )
    );
    vi.mocked(invokeOffice).mockImplementation(async (operation) => {
      if (operation === 'transact') latest = view(5);
      if (operation === 'export')
        return { ...latest, attachmentId: 'export-v5', name: '修订.docx' };
      return latest;
    });
    await act(async () => {
      await result.current.run('export');
    });
    expect(invokeOffice).toHaveBeenCalledWith(
      'transact',
      expect.objectContaining({
        documentId: 'doc',
        baseVersion: 4,
        baseDigest: '4'.repeat(64),
        commands: [{ type: 'setTextBody', blockId: 'p1', text: '人工内容' }]
      }),
      expect.any(String)
    );
    expect(result.current.dirty).toBe(false);
    const operations = vi.mocked(invokeOffice).mock.calls.map(([operation]) => operation);
    expect(operations.indexOf('transact')).toBeLessThan(operations.indexOf('export'));
    expect(invokeOffice).toHaveBeenCalledWith(
      'export',
      { documentId: 'doc', targetVersion: 5 },
      expect.any(String)
    );
    expect(downloadOfficeAttachment).toHaveBeenCalledWith('export-v5', '修订.docx');
  }
);

it('retries a lost export response with the same inspected version and operation identity', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  let exportAttempts = 0;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'export') {
      if (++exportAttempts === 1) {
        latest = version(5);
        throw new TypeError('export response lost');
      }
      return { ...version(4), attachmentId: 'export-v4', name: '稿件.docx' };
    }
    return latest;
  });
  await act(async () => {
    expect(await result.current.run('export')).toBe(true);
  });
  const exports = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([operation]) => operation === 'export');
  expect(exports).toHaveLength(2);
  expect(exports[0]).toEqual([
    'export',
    { documentId: 'doc', targetVersion: 4 },
    expect.any(String)
  ]);
  expect(exports[1]).toEqual(exports[0]);
  expect(downloadOfficeAttachment).toHaveBeenCalledExactlyOnceWith('export-v4', '稿件.docx');
});

it('keeps the draft and does not export when its preceding save fails', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage('p1', [{ type: 'setTextBody', blockId: 'p1', text: '未保存' }], '未保存')
  );
  vi.mocked(invokeOffice).mockRejectedValueOnce(new ApiError(409, 'conflict'));
  await act(async () => {
    expect(await result.current.run('export')).toBe(false);
  });
  expect(result.current.values.p1).toBe('未保存');
  expect(vi.mocked(invokeOffice).mock.calls.some(([operation]) => operation === 'export')).toBe(
    false
  );
  expect(downloadOfficeAttachment).not.toHaveBeenCalled();
});

it('automatically resolves a lost response using the same operation identity', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage('p1', [{ type: 'setTextBody', blockId: 'p1', text: '保留' }], '保留')
  );
  vi.mocked(invokeOffice).mockRejectedValueOnce(new TypeError('response lost'));
  await act(async () => {
    await result.current.save();
  });
  expect(result.current.uncertain).toBe(false);
  const first = vi.mocked(invokeOffice).mock.calls.find(([operation]) => operation === 'transact');

  const writes = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([operation]) => operation === 'transact');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(first);
  expect(result.current.uncertain).toBe(false);
});

it('keeps the original baseline and requires review of concurrent agent changes', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage('p1', [{ type: 'setTextBody', blockId: 'p1', text: '未保存' }], '未保存')
  );
  latest = version(5);
  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.conflict).toBe(true);
  expect(result.current.document?.version).toBe(4);
  expect(result.current.values.p1).toBe('未保存');
  await act(async () => {
    await result.current.save();
  });
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('rejects a stale write without discarding drafts or retrying on a newer baseline', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage('p1', [{ type: 'setTextBody', blockId: 'p1', text: '未保存' }], '未保存')
  );
  vi.mocked(invokeOffice).mockRejectedValueOnce(new ApiError(409, 'conflict'));
  await act(async () => {
    await result.current.save();
  });
  expect(result.current.conflict).toBe(true);
  expect(result.current.values.p1).toBe('未保存');
  expect(result.current.uncertain).toBe(false);
});

it('recovers an acknowledged save with reads only when the subsequent inspect fails', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '已经保存' }],
      '已经保存'
    )
  );
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') return { ...version(5), result: {} };
    throw new TypeError('inspect response lost');
  });
  await act(async () => {
    await result.current.save();
  });
  expect(result.current.awaitingRefresh).toBe(true);
  expect(result.current.uncertain).toBe(false);
  expect(result.current.dirty).toBe(false);
  expect(result.current.values.p1).toBe('已经保存');
  act(() =>
    result.current.stage(
      'p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '不能写旧版本' }],
      '不能写旧版本'
    )
  );
  await act(async () => {
    await result.current.save();
    await result.current.retryPending();
  });
  expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(1);
  vi.mocked(invokeOffice).mockResolvedValue(version(5));
  await act(async () => {
    await result.current.discard();
  });
  expect(result.current.document?.version).toBe(5);
  expect(result.current.awaitingRefresh).toBe(false);
  expect(result.current.values).toEqual({});
});

it('re-inspects a PPT after a save receipt with partial metadata', async () => {
  const complete = {
    ...version(5),
    format: 'pptx' as const,
    result: {
      inspect: {
        slides: [{ slideId: 'slide-1', elements: [] }]
      }
    }
  };
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '演示.pptx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  let saved = false;
  let inspectedAfterSave = false;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      saved = true;
      return {
        ...complete,
        result: { inspect: { appliedCommands: 1 } }
      } as OfficeDocument;
    }
    if (operation === 'inspect' && saved) inspectedAfterSave = true;
    return complete;
  });

  await act(async () => {
    await result.current.apply('text:body', [
      { type: 'setTextBody', elementId: 'body', text: '新正文' }
    ]);
  });

  expect(result.current.document?.version).toBe(5);
  expect(result.current.document?.result?.inspect?.slides).toHaveLength(1);
  expect(inspectedAfterSave).toBe(true);
});

it('applies edits in real time against the current baseline without a save step', async () => {
  const { result } = renderHook(() =>
    useOfficeSession({ attachmentId: 'original', name: '原件.pptx' })
  );
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') latest = version(5);
    return latest;
  });
  let committed: boolean | undefined = false;
  await act(async () => {
    committed = await result.current.apply('style:e1', [
      { type: 'setElementStyle', elementId: 'e1', bold: true }
    ]);
  });
  expect(committed).toBe(true);
  const transacts = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([operation]) => operation === 'transact');
  expect(transacts).toHaveLength(1);
  expect(transacts[0]?.[1]).toMatchObject({
    documentId: 'doc',
    commands: [{ type: 'setElementStyle', elementId: 'e1', bold: true }]
  });
  expect(result.current.document?.version).toBe(5);
  expect(result.current.dirty).toBe(false);
});

it('queues the newest gesture while a commit is in flight and never sends the stale one', async () => {
  const { result } = renderHook(() =>
    useOfficeSession({ attachmentId: 'original', name: '原件.pptx' })
  );
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') {
      if (gate) await gate;
      return latest;
    }
    return latest;
  });
  let first: Promise<boolean> | undefined;
  act(() => {
    first = result.current.apply('style:e1', [
      { type: 'setElementStyle', elementId: 'e1', bold: true }
    ]);
  });
  let queued: Promise<boolean> | undefined;
  act(() => {
    queued = result.current.apply('style:e1', [
      { type: 'setElementStyle', elementId: 'e1', bold: true, italic: true }
    ]);
  });
  expect(queued).toBeUndefined();
  await act(async () => {
    releaseFirst();
    await first;
  });
  await waitFor(() => expect(result.current.busy).toBe(''));
  const commands = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([operation]) => operation === 'transact')
    .map(([, input]) => (input as { commands: unknown }).commands);
  expect(commands).toHaveLength(2);
  expect(commands.at(-1)).toEqual([
    { type: 'setElementStyle', elementId: 'e1', bold: true, italic: true }
  ]);
});

it('rebases queued PPT text onto the inspected revision, including a revert to original text', async () => {
  latest = pptVersion(4, '原文');
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '演示.pptx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  let finishFirst!: (saved: OfficeDocument) => void;
  let finishSecond!: (saved: OfficeDocument) => void;
  const firstMutation = new Promise<OfficeDocument>((resolve) => {
    finishFirst = resolve;
  });
  const secondMutation = new Promise<OfficeDocument>((resolve) => {
    finishSecond = resolve;
  });
  let mutations = 0;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') return ++mutations === 1 ? firstMutation : secondMutation;
    return latest;
  });
  const original = pptVersion(4, '原文').result!.inspect!.slides![0]!.elements[0]!;
  let first!: Promise<boolean> | undefined;
  act(() => {
    first = result.current.apply('text:body', pptTextCommands(original, '第一次'), '第一次');
  });
  act(() => {
    result.current.apply('text:body', pptTextCommands(original, '原文'), '原文');
  });
  expect(result.current.values['text:body']).toBe('原文');
  latest = pptVersion(5, '第一次');
  await act(async () => {
    finishFirst(pptVersion(5, '第一次'));
    await first;
  });
  await waitFor(() => expect(mutations).toBe(2));
  const writes = vi
    .mocked(invokeOffice)
    .mock.calls.filter(([operation]) => operation === 'transact');
  expect(writes[1]?.[1]).toEqual(
    expect.objectContaining({
      commands: pptTextCommands(
        pptVersion(5, '第一次').result!.inspect!.slides![0]!.elements[0]!,
        '原文'
      )
    })
  );
  expect(result.current.values['text:body']).toBe('原文');
  latest = pptVersion(6, '原文');
  await act(async () => {
    finishSecond(pptVersion(6, '原文'));
  });
  await waitFor(() => expect(result.current.document?.version).toBe(6));
});

it('preserves a rejected real-time edit for resolving an actual content conflict', async () => {
  const { result } = renderHook(() =>
    useOfficeSession({ attachmentId: 'original', name: '原件.pptx' })
  );
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact') throw new ApiError(409, 'conflict');
    return version(7);
  });
  await act(async () => {
    result.current.apply('style:e1', [{ type: 'setElementStyle', elementId: 'e1', bold: true }]);
  });
  await waitFor(() => expect(result.current.conflict).toBe(true));
  expect(result.current.dirty).toBe(true);
  expect(result.current.staged['style:e1']).toEqual([
    { type: 'setElementStyle', elementId: 'e1', bold: true }
  ]);
});

it('opens a document when crypto.randomUUID is unavailable', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis.crypto, 'randomUUID');
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value: undefined
  });
  try {
    const { result } = renderHook(() =>
      useOfficeSession({ attachmentId: 'original', name: '原件.docx' })
    );
    await waitFor(() => expect(result.current.document?.version).toBe(4));
    expect(invokeOffice).toHaveBeenCalledWith(
      'open',
      { attachmentId: 'original' },
      expect.any(String)
    );
  } finally {
    if (original) Object.defineProperty(globalThis.crypto, 'randomUUID', original);
    else delete (globalThis.crypto as { randomUUID?: unknown }).randomUUID;
  }
});

it('undoes a collaborator turn at the last immutable save of the previous writer', async () => {
  latest = {
    ...version(9),
    result: {
      ...latest.result,
      collaborationVersions: [
        { first: 1, last: 3, author: 'agent' },
        { first: 4, last: 6, author: 'human' },
        { first: 7, last: 9, author: 'agent' }
      ]
    }
  };
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(9));
  await act(async () => {
    await result.current.undo();
  });
  expect(invokeOffice).toHaveBeenCalledWith(
    'undo',
    expect.objectContaining({ targetVersion: 6 }),
    expect.any(String)
  );
});

it('undoes and redoes local drafts, then restores exact saved versions', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage('p1', [{ type: 'setTextBody', blockId: 'p1', text: '修订' }], '修订')
  );
  await act(async () => {
    await result.current.undo();
  });
  expect(result.current.dirty).toBe(false);
  await act(async () => {
    await result.current.redo();
  });
  expect(result.current.values.p1).toBe('修订');
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact' || operation === 'undo') latest = version(latest.version + 1);
    return latest;
  });
  await act(async () => {
    await result.current.save();
  });
  await act(async () => {
    await result.current.undo();
  });
  expect(invokeOffice).toHaveBeenCalledWith(
    'undo',
    expect.objectContaining({ targetVersion: 4 }),
    expect.any(String)
  );
  await act(async () => {
    await result.current.redo();
  });
  expect(invokeOffice).toHaveBeenCalledWith(
    'undo',
    expect.objectContaining({ targetVersion: 5 }),
    expect.any(String)
  );
});

it('does not jump across a newer Agent revision using an older human undo entry', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'transact' || operation === 'undo') latest = version(latest.version + 1);
    return latest;
  });
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '人工版本' }],
      '人工版本'
    )
  );
  await act(async () => {
    await result.current.save();
  });
  latest = version(6);
  await act(async () => {
    await result.current.refresh();
  });
  await act(async () => {
    await result.current.undo();
  });
  expect(invokeOffice).toHaveBeenCalledWith(
    'undo',
    expect.objectContaining({
      baseVersion: 6,
      targetVersion: 5
    }),
    expect.any(String)
  );
  latest = version(8);
  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.canRedo).toBe(false);
  const writes = vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'undo').length;
  await act(async () => {
    expect(await result.current.redo()).toBe(false);
  });
  expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'undo')).toHaveLength(writes);
});

it('saves range pastes and structural edits in their actual order', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '数据.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'paste',
      [{ type: 'setRangeValues', sheetId: 's1', range: 'A1:B1', values: [[1, 2]] }],
      { 'cell:s1:A1': '1', 'cell:s1:B1': '2' }
    )
  );
  act(() =>
    result.current.stage(
      'cell',
      [{ type: 'setTableCell', sheetId: 's1', cell: 'A1', number: 3 }],
      '3'
    )
  );
  await act(async () => {
    await result.current.run('transact', {
      commands: [{ type: 'freezePanes', sheetId: 's1', frozenRows: 1, frozenColumns: 0 }]
    });
  });
  const write = vi.mocked(invokeOffice).mock.calls.find(([op]) => op === 'transact');
  expect((write?.[1].commands as Array<{ type: string }>).map((command) => command.type)).toEqual([
    'setRangeValues',
    'setTableCell',
    'freezePanes'
  ]);
  expect(result.current.dirty).toBe(false);
});

const recoveryWrapper = ({ children }: { children: ReactNode }) => (
  <EditorDraftScope.Provider value="account:session-a">{children}</EditorDraftScope.Provider>
);

it('keeps live drafts and local undo through first-send admission, but isolates an ordinary session switch', async () => {
  let scope = 'account:new';
  let continuation: EditorScopeContinuation | undefined;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <FileEditingProvider draftScope={scope} continuation={continuation}>
      {children}
    </FileEditingProvider>
  );
  const { result, rerender } = renderHook(
    () => useOfficeSession({ documentId: 'doc', name: 'draft.docx' }),
    { wrapper }
  );
  await waitFor(() => expect(result.current.loading).toBe(false));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '第一处人工内容' }],
      '第一处人工内容'
    )
  );
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '第二处人工内容' }],
      '第二处人工内容'
    )
  );
  scope = 'account:session';
  continuation = { from: 'account:new', to: scope, key: 'admission' };
  rerender();
  expect(result.current.loading).toBe(false);
  expect(result.current.values['block:p1']).toBe('第二处人工内容');
  await act(async () => {
    await result.current.undo();
  });
  expect(result.current.values['block:p1']).toBe('第一处人工内容');
  expect(localStorage.getItem(editorDraftKey(scope, 'office:doc'))).toContain('第一处人工内容');
  expect(localStorage.getItem(editorDraftKey('account:new', 'office:doc'))).toBeNull();
  scope = 'account:other';
  continuation = undefined;
  rerender();
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.dirty).toBe(false);
  expect(result.current.values['block:p1']).toBeUndefined();
});

it('accepts an in-flight save once across first-send admission and retains subsequent typing', async () => {
  let scope = 'account:new';
  const continuation: { current: EditorScopeContinuation | undefined } = { current: undefined };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <FileEditingProvider draftScope={scope} continuation={continuation.current}>
      {children}
    </FileEditingProvider>
  );
  let commit!: (view: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'transact'
      ? new Promise((resolve) => {
          commit = resolve;
        })
      : latest
  );
  const { result, rerender } = renderHook(
    () => useOfficeSession({ documentId: 'doc', name: 'draft.docx' }),
    { wrapper }
  );
  await waitFor(() => expect(result.current.loading).toBe(false));
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '提交内容' }],
      '提交内容'
    )
  );
  let saved!: Promise<boolean>;
  act(() => {
    saved = result.current.save();
  });
  await waitFor(() => expect(commit).toBeTypeOf('function'));
  scope = 'account:session';
  continuation.current = { from: 'account:new', to: scope, key: 'admission' };
  rerender();
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '保存时继续输入' }],
      '保存时继续输入'
    )
  );
  latest = version(5);
  await act(async () => {
    commit(latest);
    expect(await saved).toBe(true);
  });
  expect(result.current.document?.version).toBe(5);
  expect(result.current.values['block:p1']).toBe('保存时继续输入');
  expect(result.current.dirty).toBe(true);
  expect(result.current.uncertain).toBe(false);
  expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(1);
  const recovery = JSON.parse(localStorage.getItem(editorDraftKey(scope, 'office:doc'))!);
  expect(recovery.data.baseline.version).toBe(5);
  expect(recovery.data.draft.values['block:p1']).toBe('保存时继续输入');
});

it.each(['docx', 'xlsx', 'pptx', 'markdown'] as const)(
  'restores %s drafts after unmount and clears only confirmed saves',
  async (format) => {
    latest = { ...version(4), format };
    const source = { documentId: 'doc', name: `draft.${format}` };
    const first = renderHook(() => useOfficeSession(source), { wrapper: recoveryWrapper });
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    act(() =>
      first.result.current.stage(
        'p1',
        [{ type: 'setTextBody', blockId: 'p1', text: 'recovery' }],
        'recovery'
      )
    );
    await act(async () => expect(await first.result.current.canLeave()).toBe(true));
    expect(confirmClose).not.toHaveBeenCalled();
    first.unmount();
    const second = renderHook(() => useOfficeSession(source), { wrapper: recoveryWrapper });
    await waitFor(() => expect(second.result.current.recovered).toBe(true));
    expect(second.result.current.values.p1).toBe('recovery');
    expect(second.result.current.dirty).toBe(true);
    latest = { ...version(5), format };
    await act(async () => expect(await second.result.current.save()).toBe(true));
    expect(localStorage.getItem(editorDraftKey('account:session-a', 'office:doc'))).toBeNull();
  }
);

it('restores the original baseline on a version conflict without replaying a write', async () => {
  const first = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'a.docx' }), {
    wrapper: recoveryWrapper
  });
  await waitFor(() => expect(first.result.current.loading).toBe(false));
  act(() =>
    first.result.current.stage(
      'p1',
      [{ type: 'setTextBody', blockId: 'p1', text: 'local' }],
      'local'
    )
  );
  first.unmount();
  latest = version(5);
  const next = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'a.docx' }), {
    wrapper: recoveryWrapper
  });
  await waitFor(() => expect(next.result.current.conflict).toBe(true));
  expect(next.result.current.document?.version).toBe(4);
  expect(next.result.current.values.p1).toBe('local');
  await act(async () => expect(await next.result.current.save()).toBe(false));
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => op === 'transact')).toBe(false);
});

it('preserves failed-save receipt identity across refresh and retries exactly that operation', async () => {
  const first = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'a.docx' }), {
    wrapper: recoveryWrapper
  });
  await waitFor(() => expect(first.result.current.loading).toBe(false));
  act(() =>
    first.result.current.stage(
      'p1',
      [{ type: 'setTextBody', blockId: 'p1', text: 'pending' }],
      'pending'
    )
  );
  vi.mocked(invokeOffice).mockImplementation(async (op) => {
    if (op === 'transact') throw new ApiError(503, 'offline');
    return latest;
  });
  await act(async () => expect(await first.result.current.save()).toBe(false));
  const original = vi.mocked(invokeOffice).mock.calls.find(([op]) => op === 'transact');
  first.unmount();
  const next = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'a.docx' }), {
    wrapper: recoveryWrapper
  });
  await waitFor(() => expect(next.result.current.uncertain).toBe(true));
  expect(next.result.current.values.p1).toBe('pending');
  vi.mocked(invokeOffice).mockImplementation(async () => latest);
  await act(async () => expect(await next.result.current.retryPending()).toBe(true));
  expect(
    vi
      .mocked(invokeOffice)
      .mock.calls.filter(([op]) => op === 'transact')
      .at(-1)
  ).toEqual(original);
  expect(localStorage.getItem(editorDraftKey('account:session-a', 'office:doc'))).toBeNull();
});

it('warns on unavailable recovery storage and still asks before losing the in-memory draft', async () => {
  const hook = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'a.docx' }), {
    wrapper: recoveryWrapper
  });
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota');
  });
  try {
    act(() =>
      hook.result.current.stage(
        'p1',
        [{ type: 'setTextBody', blockId: 'p1', text: 'keep' }],
        'keep'
      )
    );
    await waitFor(() => expect(hook.result.current.error).toContain('浏览器存储'));
    confirmClose.mockResolvedValue(false);
    await act(async () => expect(await hook.result.current.canLeave()).toBe(false));
    expect(hook.result.current.values.p1).toBe('keep');
  } finally {
    storage.mockRestore();
  }
});

it('undoes and redoes a recovered draft locally without reverting a server revision', async () => {
  const source = { documentId: 'doc', name: 'a.docx' };
  const first = renderHook(() => useOfficeSession(source), { wrapper: recoveryWrapper });
  await waitFor(() => expect(first.result.current.loading).toBe(false));
  act(() =>
    first.result.current.stage(
      'p1',
      [{ type: 'setTextBody', blockId: 'p1', text: 'recover' }],
      'recover'
    )
  );
  first.unmount();
  const next = renderHook(() => useOfficeSession(source), { wrapper: recoveryWrapper });
  await waitFor(() => expect(next.result.current.recovered).toBe(true));
  await act(async () => expect(await next.result.current.undo()).toBe(true));
  expect(next.result.current.dirty).toBe(false);
  await act(async () => expect(await next.result.current.redo()).toBe(true));
  expect(next.result.current.values.p1).toBe('recover');
  expect(vi.mocked(invokeOffice).mock.calls.some(([op]) => ['undo', 'transact'].includes(op))).toBe(
    false
  );
});

it('retains a new paragraph selection replacement while the preceding text save is in flight', async () => {
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '输入.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  let finish!: (value: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) =>
    operation === 'transact'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : latest
  );
  act(() =>
    result.current.stage(
      'block:p1',
      [{ type: 'setTextBody', blockId: 'p1', text: '前文旧选择' }],
      '前文旧选择'
    )
  );
  let saving!: Promise<boolean>;
  act(() => {
    saving = result.current.save();
  });
  await waitFor(() => expect(result.current.busy).toBe('transact'));
  const replacement = {
    type: 'replaceParagraphRange',
    text: '新',
    ranges: [
      { blockId: 'p1', start: 2, end: 5, expectedText: '前文旧选择' },
      { blockId: 'p2', start: 0, end: 2, expectedText: '选择后文' }
    ]
  };
  act(() =>
    result.current.stage('word-selection-input:1', [replacement], { 'block:p1': '前文新后文' })
  );
  latest = {
    ...version(5),
    result: {
      inspect: {
        kind: 'docx',
        blocks: [
          { blockId: 'p1', type: 'paragraph', text: '前文旧选择' },
          { blockId: 'p2', type: 'paragraph', text: '选择后文' }
        ]
      }
    }
  };
  await act(async () => {
    finish(latest);
    await saving;
  });
  expect(result.current.document?.version).toBe(5);
  expect(result.current.staged).toEqual({ 'word-selection-input:1': [replacement] });
  expect(result.current.values['block:p1']).toBe('前文新后文');
  expect(result.current.dirty).toBe(true);
});

it('keeps rapid typing local and coalesces recovery serialization outside key events', async () => {
  const hook = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'a.docx' }), {
    wrapper: recoveryWrapper
  });
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  const storage = vi.spyOn(Storage.prototype, 'setItem');
  try {
    for (const text of ['a', 'ab', 'abc中文'])
      act(() =>
        hook.result.current.stage('block:p1', [{ type: 'setTextBody', blockId: 'p1', text }], text)
      );
    expect(hook.result.current.values['block:p1']).toBe('abc中文');
    expect(storage).not.toHaveBeenCalled();
    await waitFor(() => expect(storage).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem(editorDraftKey('account:session-a', 'office:doc'))).toContain(
      'abc中文'
    );
  } finally {
    storage.mockRestore();
    hook.unmount();
  }
});

it.each(['pagehide', 'unmount'] as const)(
  'flushes pending recovery on %s before the typing timer runs',
  async (event) => {
    const hook = renderHook(() => useOfficeSession({ documentId: 'doc', name: 'a.docx' }), {
      wrapper: recoveryWrapper
    });
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    act(() =>
      hook.result.current.stage(
        'block:p1',
        [{ type: 'setTextBody', blockId: 'p1', text: '最后输入' }],
        '最后输入'
      )
    );
    if (event === 'unmount') hook.unmount();
    else act(() => window.dispatchEvent(new Event('pagehide')));
    expect(localStorage.getItem(editorDraftKey('account:session-a', 'office:doc'))).toContain(
      '最后输入'
    );
    if (event !== 'unmount') hook.unmount();
  }
);

it('keeps in-flight sheet key re-insertion order and range reconciliation across consecutive saves', async () => {
  latest = sheetVersion(4);
  let finishSave!: (value: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'open') return sheetVersion(1);
    if (operation === 'transact') {
      return await new Promise<OfficeDocument>((resolve) => {
        finishSave = resolve;
      });
    }
    return latest;
  });
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '账本.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() =>
    result.current.stage(
      'cell:sheet-1:B1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: '触发保存' }],
      '触发保存'
    )
  );
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.run('transact', {});
  });
  await waitFor(() => expect(typeof finishSave).toBe('function'));
  act(() => {
    result.current.stage(
      'cell:sheet-1:A1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: 'plain' }],
      'plain'
    );
    result.current.stage(
      'paste:sheet-1:A1:A2',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'A1:A2',
          values: [['r1'], ['r2']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:A1': 'r1', 'cell:sheet-1:A2': 'r2' }
    );
    result.current.stage(
      'cell:sheet-1:A1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: 'quoted\rline' }],
      'quoted\rline'
    );
  });
  latest = sheetVersion(5);
  await act(async () => {
    finishSave(latest);
    await firstSave;
  });
  expect(Object.entries(result.current.staged)).toEqual([
    [
      'paste:sheet-1:A1:A2',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'A2:A2',
          values: [['r2']],
          parseFormulas: true
        }
      ]
    ],
    [
      'cell:sheet-1:A1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: 'quoted\rline' }]
    ]
  ]);
  let secondSave!: Promise<boolean>;
  act(() => {
    secondSave = result.current.run('transact', {});
  });
  await waitFor(() =>
    expect(vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')).toHaveLength(2)
  );
  const secondTransact = vi.mocked(invokeOffice).mock.calls.filter(([op]) => op === 'transact')[1]!;
  expect(secondTransact[1]).toMatchObject({
    commands: [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'A2:A2', values: [['r2']] },
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: 'quoted\rline' }
    ]
  });
  latest = sheetVersion(6);
  await act(async () => {
    finishSave(latest);
    await secondSave;
  });
});

it('preserves inlineStr text type and clears an in-flight formula when restoring during save', async () => {
  const inlineVersion = (number: number): OfficeDocument => ({
    documentId: 'doc',
    version: number,
    digest: String(number).repeat(64),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 'sheet-1',
            name: '明细',
            rowCount: 1,
            cells: [
              { cell: 'A1', value: '12345678901234.5', rawValue: '' },
              { cell: 'B1', value: '原始文本', rawValue: '' }
            ]
          }
        ]
      }
    }
  });
  latest = inlineVersion(4);
  let finishSave!: (value: OfficeDocument) => void;
  vi.mocked(invokeOffice).mockImplementation(async (operation) => {
    if (operation === 'open') return inlineVersion(1);
    if (operation === 'transact') {
      return await new Promise<OfficeDocument>((resolve) => {
        finishSave = resolve;
      });
    }
    return latest;
  });
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '账本.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() => {
    result.current.stage(
      'cell:sheet-1:A1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: 'edited' }],
      'edited'
    );
    result.current.stage(
      'paste:sheet-1:B1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'B1:B1',
          values: [['=1+1']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:B1': '=1+1' }
    );
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.run('transact', {});
  });
  await waitFor(() => expect(typeof finishSave).toBe('function'));
  act(() => {
    result.current.stage('cell:sheet-1:A1', [], '12345678901234.5');
    result.current.stage('cell:sheet-1:B1', [], '原始文本');
  });
  latest = inlineVersion(5);
  await act(async () => {
    finishSave(latest);
    await firstSave;
  });
  expect(result.current.staged).toEqual({
    'cell:sheet-1:A1': [
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'A1', value: '12345678901234.5' }
    ],
    'cell:sheet-1:B1': [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: '原始文本' }
    ]
  });
});

it('retains a leading clear on restores and follow-up edits during the post-receipt inspect window over a formula save', async () => {
  const sheetAt = (
    number: number,
    b1: { cell: string; value: string; rawValue?: string; formula?: string }
  ): OfficeDocument => ({
    documentId: 'doc',
    version: number,
    digest: String(number).repeat(64),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 'sheet-1',
            name: '明细',
            rowCount: 1,
            cells: [b1]
          }
        ]
      }
    }
  });
  let finishSave!: (value: OfficeDocument) => void;
  let finishInspect: ((value: OfficeDocument) => void) | undefined;
  let holdNextInspect = false;
  const savedTransacts: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'open') return sheetAt(1, { cell: 'B1', value: '原始文本', rawValue: '' });
    if (operation === 'transact') {
      savedTransacts.push(input);
      if (savedTransacts.length === 1) {
        return await new Promise<OfficeDocument>((resolve) => {
          finishSave = resolve;
        });
      }
      return sheetAt(6, { cell: 'B1', value: '改写后', rawValue: '' });
    }
    if (operation === 'inspect' && holdNextInspect) {
      holdNextInspect = false;
      return await new Promise<OfficeDocument>((resolve) => {
        finishInspect = resolve;
      });
    }
    return savedTransacts.length >= 2
      ? sheetAt(6, { cell: 'B1', value: '改写后', rawValue: '' })
      : savedTransacts.length === 1
        ? sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' })
        : sheetAt(4, { cell: 'B1', value: '原始文本', rawValue: '' });
  });
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '账本.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() => {
    result.current.stage(
      'paste:sheet-1:B1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'B1:B1',
          values: [['=1+1']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:B1': '=1+1' }
    );
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.run('transact', {});
  });
  await waitFor(() => expect(typeof finishSave).toBe('function'));
  holdNextInspect = true;
  await act(async () => {
    finishSave(sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' }));
    await Promise.resolve();
  });
  await waitFor(() => expect(typeof finishInspect).toBe('function'));
  act(() => {
    result.current.stage('cell:sheet-1:B1', [], '原始文本');
    result.current.stage(
      'cell:sheet-1:B1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: '改写后' }],
      '改写后'
    );
  });
  await act(async () => {
    finishInspect?.(sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' }));
    await firstSave;
  });
  expect(result.current.staged).toEqual({
    'cell:sheet-1:B1': [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: '改写后' }
    ]
  });
  let secondSave!: Promise<boolean>;
  await act(async () => {
    secondSave = result.current.run('transact', {});
    expect(await secondSave).toBe(true);
  });
  expect(savedTransacts[1]).toMatchObject({
    commands: [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: '改写后' }
    ]
  });
});

it('keeps the leading clear when re-editing after inspect settles following an in-flight restore', async () => {
  const sheetAt = (
    number: number,
    b1: { cell: string; value: string; rawValue?: string; formula?: string }
  ): OfficeDocument => ({
    documentId: 'doc',
    version: number,
    digest: String(number).repeat(64),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 'sheet-1', name: '明细', rowCount: 1, cells: [b1] }]
      }
    }
  });
  let finishSave!: (value: OfficeDocument) => void;
  let finishInspect: ((value: OfficeDocument) => void) | undefined;
  let holdNextInspect = false;
  const savedTransacts: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'open') return sheetAt(1, { cell: 'B1', value: '原始文本', rawValue: '' });
    if (operation === 'transact') {
      savedTransacts.push(input);
      if (savedTransacts.length === 1) {
        return await new Promise<OfficeDocument>((resolve) => {
          finishSave = resolve;
        });
      }
      return sheetAt(6, { cell: 'B1', value: '二次改写', rawValue: '' });
    }
    if (operation === 'inspect' && holdNextInspect) {
      holdNextInspect = false;
      return await new Promise<OfficeDocument>((resolve) => {
        finishInspect = resolve;
      });
    }
    return savedTransacts.length >= 2
      ? sheetAt(6, { cell: 'B1', value: '二次改写', rawValue: '' })
      : savedTransacts.length === 1
        ? sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' })
        : sheetAt(4, { cell: 'B1', value: '原始文本', rawValue: '' });
  });
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '账本.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() => {
    result.current.stage(
      'paste:sheet-1:B1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'B1:B1',
          values: [['=1+1']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:B1': '=1+1' }
    );
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.run('transact', {});
  });
  await waitFor(() => expect(typeof finishSave).toBe('function'));
  holdNextInspect = true;
  await act(async () => {
    finishSave(sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' }));
    await Promise.resolve();
  });
  await waitFor(() => expect(typeof finishInspect).toBe('function'));
  act(() => {
    result.current.stage('cell:sheet-1:B1', [], '原始文本');
  });
  await act(async () => {
    finishInspect?.(sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' }));
    await firstSave;
  });
  act(() => {
    result.current.stage(
      'cell:sheet-1:B1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: '二次改写' }],
      '二次改写'
    );
  });
  expect(result.current.staged).toEqual({
    'cell:sheet-1:B1': [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: '二次改写' }
    ]
  });
  act(() => {
    result.current.stage(
      'paste:sheet-1:A1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'A1:B1',
          values: [['左', '粘贴覆盖']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:A1': '左', 'cell:sheet-1:B1': '粘贴覆盖' }
    );
  });
  expect(result.current.staged).toEqual({
    'paste:sheet-1:A1:B1': [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      {
        type: 'setRangeValues',
        sheetId: 'sheet-1',
        range: 'A1:B1',
        values: [['左', '粘贴覆盖']],
        parseFormulas: true
      }
    ]
  });
  await act(async () => {
    expect(await result.current.run('transact', {})).toBe(true);
  });
  expect(savedTransacts[1]).toMatchObject({
    commands: [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      {
        type: 'setRangeValues',
        sheetId: 'sheet-1',
        range: 'A1:B1',
        values: [['左', '粘贴覆盖']],
        parseFormulas: true
      }
    ]
  });
});

it('prepends cell clears for multi-cell pastes over a saving or previously restored formula cell', async () => {
  const sheetAt = (
    number: number,
    b1: { cell: string; value: string; rawValue?: string; formula?: string }
  ): OfficeDocument => ({
    documentId: 'doc',
    version: number,
    digest: String(number).repeat(64),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 'sheet-1',
            name: '明细',
            rowCount: 1,
            cells: [{ cell: 'A1', value: '左', rawValue: '' }, b1]
          }
        ]
      }
    }
  });
  let finishSave!: (value: OfficeDocument) => void;
  const savedTransacts: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'open') return sheetAt(1, { cell: 'B1', value: '原始文本', rawValue: '' });
    if (operation === 'transact') {
      savedTransacts.push(input);
      if (savedTransacts.length === 1) {
        return await new Promise<OfficeDocument>((resolve) => {
          finishSave = resolve;
        });
      }
      return sheetAt(6, { cell: 'B1', value: '右', rawValue: '' });
    }
    return savedTransacts.length >= 2
      ? sheetAt(6, { cell: 'B1', value: '右', rawValue: '' })
      : savedTransacts.length === 1
        ? sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' })
        : sheetAt(4, { cell: 'B1', value: '原始文本', rawValue: '' });
  });
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '账本.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() => {
    result.current.stage(
      'paste:sheet-1:B1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'B1:B1',
          values: [['=1+1']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:B1': '=1+1' }
    );
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.run('transact', {});
  });
  await waitFor(() => expect(typeof finishSave).toBe('function'));
  act(() => {
    result.current.stage(
      'paste:sheet-1:A1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'A1:B1',
          values: [['左', '右']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:A1': '左', 'cell:sheet-1:B1': '右' }
    );
  });
  await act(async () => {
    finishSave(sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' }));
    await firstSave;
  });
  expect(result.current.staged).toEqual({
    'paste:sheet-1:A1:B1': [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      {
        type: 'setRangeValues',
        sheetId: 'sheet-1',
        range: 'A1:B1',
        values: [['左', '右']],
        parseFormulas: true
      }
    ]
  });
  await act(async () => {
    expect(await result.current.run('transact', {})).toBe(true);
  });
  expect(savedTransacts[1]).toMatchObject({
    commands: [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      {
        type: 'setRangeValues',
        sheetId: 'sheet-1',
        range: 'A1:B1',
        values: [['左', '右']],
        parseFormulas: true
      }
    ]
  });
});

it('preserves leading clears across intermediate formula cell and paste writes before a subsequent text edit', async () => {
  const sheetAt = (
    number: number,
    b1: { cell: string; value: string; rawValue?: string; formula?: string }
  ): OfficeDocument => ({
    documentId: 'doc',
    version: number,
    digest: String(number).repeat(64),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 'sheet-1',
            name: '明细',
            rowCount: 1,
            cells: [{ cell: 'A1', value: '左', rawValue: '' }, b1]
          }
        ]
      }
    }
  });
  let finishSave!: (value: OfficeDocument) => void;
  const savedTransacts: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'open') return sheetAt(1, { cell: 'B1', value: '原始文本', rawValue: '' });
    if (operation === 'transact') {
      savedTransacts.push(input);
      if (savedTransacts.length === 1) {
        return await new Promise<OfficeDocument>((resolve) => {
          finishSave = resolve;
        });
      }
      return sheetAt(6, { cell: 'B1', value: 'right', rawValue: '' });
    }
    return savedTransacts.length >= 2
      ? sheetAt(6, { cell: 'B1', value: 'right', rawValue: '' })
      : savedTransacts.length === 1
        ? sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' })
        : sheetAt(4, { cell: 'B1', value: '原始文本', rawValue: '' });
  });
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '账本.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() => {
    result.current.stage(
      'paste:sheet-1:B1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'B1:B1',
          values: [['=1+1']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:B1': '=1+1' }
    );
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.run('transact', {});
  });
  await waitFor(() => expect(typeof finishSave).toBe('function'));
  act(() => {
    result.current.stage('cell:sheet-1:B1', [], '原始文本');
  });
  await act(async () => {
    finishSave(sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' }));
    await firstSave;
  });
  act(() => {
    result.current.stage(
      'cell:sheet-1:B1',
      [{ type: 'setCellFormula', sheetId: 'sheet-1', cell: 'B1', formula: '2+2' }],
      '=2+2'
    );
  });
  expect(result.current.staged).toEqual({
    'cell:sheet-1:B1': [{ type: 'setCellFormula', sheetId: 'sheet-1', cell: 'B1', formula: '2+2' }]
  });
  act(() => {
    result.current.stage(
      'paste:sheet-1:A1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'A1:B1',
          values: [['left', '=3+3']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:A1': 'left', 'cell:sheet-1:B1': '=3+3' }
    );
  });
  expect(result.current.staged).toEqual({
    'paste:sheet-1:A1:B1': [
      {
        type: 'setRangeValues',
        sheetId: 'sheet-1',
        range: 'A1:B1',
        values: [['left', '=3+3']],
        parseFormulas: true
      }
    ]
  });
  act(() => {
    result.current.stage(
      'cell:sheet-1:B1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: 'right' }],
      'right'
    );
  });
  await act(async () => {
    expect(await result.current.run('transact', {})).toBe(true);
  });
  expect(savedTransacts[1]).toMatchObject({
    commands: [
      {
        type: 'setRangeValues',
        sheetId: 'sheet-1',
        range: 'A1:A1',
        values: [['left']],
        parseFormulas: true
      },
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: 'right' }
    ]
  });
});

it('omits synthetic clear when overwriting an in-flight formula cell or paste cell with another formula without a prior clear', async () => {
  const sheetAt = (
    number: number,
    e4: { cell: string; value: string; rawValue?: string; formula?: string }
  ): OfficeDocument => ({
    documentId: 'doc',
    version: number,
    digest: String(number).repeat(64),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 'sheet-1',
            name: '汇总',
            rowCount: 4,
            cells: [{ cell: 'D4', value: '左', rawValue: '' }, e4]
          }
        ]
      }
    }
  });
  let finishSave!: (value: OfficeDocument) => void;
  const savedTransacts: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'open') return sheetAt(1, { cell: 'E4', value: '0', rawValue: '0' });
    if (operation === 'transact') {
      savedTransacts.push(input);
      if (savedTransacts.length === 1) {
        return await new Promise<OfficeDocument>((resolve) => {
          finishSave = resolve;
        });
      }
      return sheetAt(6, { cell: 'E4', value: '6', formula: '3+3', rawValue: '6' });
    }
    return savedTransacts.length >= 2
      ? sheetAt(6, { cell: 'E4', value: '6', formula: '3+3', rawValue: '6' })
      : savedTransacts.length === 1
        ? sheetAt(5, { cell: 'E4', value: '2', formula: '1+1', rawValue: '2' })
        : sheetAt(4, { cell: 'E4', value: '0', rawValue: '0' });
  });
  const { result } = renderHook(() =>
    useOfficeSession({ documentId: 'doc', name: 'summary.xlsx' })
  );
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() => {
    result.current.stage(
      'paste:sheet-1:E4:E4',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'E4:E4',
          values: [['=1+1']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:E4': '=1+1' }
    );
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.run('transact', {});
  });
  await waitFor(() => expect(typeof finishSave).toBe('function'));
  act(() => {
    result.current.stage(
      'cell:sheet-1:E4',
      [{ type: 'setCellFormula', sheetId: 'sheet-1', cell: 'E4', formula: '2+2' }],
      '=2+2'
    );
  });
  expect(result.current.staged['cell:sheet-1:E4']).toEqual([
    { type: 'setCellFormula', sheetId: 'sheet-1', cell: 'E4', formula: '2+2' }
  ]);
  act(() => {
    result.current.stage(
      'paste:sheet-1:D4:E4',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'D4:E4',
          values: [['left', '=3+3']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:D4': 'left', 'cell:sheet-1:E4': '=3+3' }
    );
  });
  expect(result.current.staged).toEqual({
    'paste:sheet-1:D4:E4': [
      {
        type: 'setRangeValues',
        sheetId: 'sheet-1',
        range: 'D4:E4',
        values: [['left', '=3+3']],
        parseFormulas: true
      }
    ]
  });
  await act(async () => {
    finishSave(sheetAt(5, { cell: 'E4', value: '2', formula: '1+1', rawValue: '2' }));
    await firstSave;
  });
  await act(async () => {
    expect(await result.current.run('transact', {})).toBe(true);
  });
  expect(savedTransacts[1]).toMatchObject({
    commands: [
      {
        type: 'setRangeValues',
        sheetId: 'sheet-1',
        range: 'D4:E4',
        values: [['left', '=3+3']],
        parseFormulas: true
      }
    ]
  });
});

it('omits [[null]] clear when emptying a template formula cell outside input and entering a new formula', async () => {
  const summarySheet: OfficeDocument = {
    documentId: 'doc',
    version: 2,
    digest: '2'.repeat(64),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [
          {
            sheetId: 'sheet-1',
            name: '汇总',
            rowCount: 4,
            cells: [{ cell: 'E4', value: '10', formula: '1+1', rawValue: '10' }]
          }
        ]
      }
    }
  };
  const savedTransacts: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'open') return summarySheet;
    if (operation === 'transact') {
      savedTransacts.push(input);
      return { ...summarySheet, version: 3, digest: '3'.repeat(64) };
    }
    return savedTransacts.length
      ? { ...summarySheet, version: 3, digest: '3'.repeat(64) }
      : summarySheet;
  });
  const { result } = renderHook(() =>
    useOfficeSession({ documentId: 'doc', name: 'summary.xlsx' })
  );
  await waitFor(() => expect(result.current.document?.version).toBe(2));
  act(() => {
    result.current.stage(
      'cell:sheet-1:E4',
      [{ type: 'setRangeValues', sheetId: 'sheet-1', range: 'E4', values: [[null]] }],
      ''
    );
    result.current.stage(
      'cell:sheet-1:E4',
      [{ type: 'setCellFormula', sheetId: 'sheet-1', cell: 'E4', formula: '2+2' }],
      '=2+2'
    );
  });
  expect(result.current.staged).toEqual({
    'cell:sheet-1:E4': [{ type: 'setCellFormula', sheetId: 'sheet-1', cell: 'E4', formula: '2+2' }]
  });
  await act(async () => {
    expect(await result.current.run('transact', {})).toBe(true);
  });
  expect(savedTransacts[0]).toMatchObject({
    commands: [{ type: 'setCellFormula', sheetId: 'sheet-1', cell: 'E4', formula: '2+2' }]
  });
});

it('tracks formula clears across accept -> formula edit (no clear) -> text edit (with clear) cleanly', async () => {
  const sheetAt = (
    number: number,
    b1: { cell: string; value: string; rawValue?: string; formula?: string }
  ): OfficeDocument => ({
    documentId: 'doc',
    version: number,
    digest: String(number).repeat(64),
    format: 'xlsx',
    result: {
      inspect: {
        kind: 'xlsx',
        sheets: [{ sheetId: 'sheet-1', name: '明细', rowCount: 1, cells: [b1] }]
      }
    }
  });
  let finishSave!: (value: OfficeDocument) => void;
  const savedTransacts: unknown[] = [];
  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'open') return sheetAt(1, { cell: 'B1', value: '原始文本', rawValue: '' });
    if (operation === 'transact') {
      savedTransacts.push(input);
      if (savedTransacts.length === 1) {
        return await new Promise<OfficeDocument>((resolve) => {
          finishSave = resolve;
        });
      }
      return sheetAt(6, { cell: 'B1', value: 'right', rawValue: '' });
    }
    return savedTransacts.length >= 2
      ? sheetAt(6, { cell: 'B1', value: 'right', rawValue: '' })
      : savedTransacts.length === 1
        ? sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' })
        : sheetAt(4, { cell: 'B1', value: '原始文本', rawValue: '' });
  });
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '账本.xlsx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));
  act(() => {
    result.current.stage(
      'paste:sheet-1:B1:B1',
      [
        {
          type: 'setRangeValues',
          sheetId: 'sheet-1',
          range: 'B1:B1',
          values: [['=1+1']],
          parseFormulas: true
        }
      ],
      { 'cell:sheet-1:B1': '=1+1' }
    );
  });
  let firstSave!: Promise<boolean>;
  act(() => {
    firstSave = result.current.run('transact', {});
  });
  await waitFor(() => expect(typeof finishSave).toBe('function'));
  act(() => {
    result.current.stage('cell:sheet-1:B1', [], '原始文本');
  });
  await act(async () => {
    finishSave(sheetAt(5, { cell: 'B1', value: '2', formula: '1+1', rawValue: '2' }));
    await firstSave;
  });
  act(() => {
    result.current.stage(
      'cell:sheet-1:B1',
      [{ type: 'setCellFormula', sheetId: 'sheet-1', cell: 'B1', formula: '2+2' }],
      '=2+2'
    );
  });
  expect(result.current.staged).toEqual({
    'cell:sheet-1:B1': [{ type: 'setCellFormula', sheetId: 'sheet-1', cell: 'B1', formula: '2+2' }]
  });
  act(() => {
    result.current.stage(
      'cell:sheet-1:B1',
      [{ type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: 'right' }],
      'right'
    );
  });
  expect(result.current.staged).toEqual({
    'cell:sheet-1:B1': [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: 'right' }
    ]
  });
  await act(async () => {
    expect(await result.current.run('transact', {})).toBe(true);
  });
  expect(savedTransacts[1]).toMatchObject({
    commands: [
      { type: 'setRangeValues', sheetId: 'sheet-1', range: 'B1', values: [[null]] },
      { type: 'setTableCell', sheetId: 'sheet-1', cell: 'B1', value: 'right' }
    ]
  });
});

it('does not stage, persist, or replay a revision-pinned apply rejected while a request is in flight', async () => {
  const savedTransacts: Array<Record<string, unknown>> = [];
  let finishFirst!: (doc: OfficeDocument) => void;
  const { result } = renderHook(() => useOfficeSession({ documentId: 'doc', name: '稿件.docx' }));
  await waitFor(() => expect(result.current.document?.version).toBe(4));

  vi.mocked(invokeOffice).mockImplementation(async (operation, input) => {
    if (operation === 'transact') {
      savedTransacts.push(input);
      if (savedTransacts.length === 1) {
        return await new Promise<OfficeDocument>((resolve) => {
          finishFirst = resolve;
        });
      }
      latest = version(6);
      return latest;
    }
    return latest;
  });

  let firstSave: Promise<boolean> | undefined;
  act(() => {
    firstSave = result.current.apply('style:e1', [
      { type: 'setElementStyle', elementId: 'e1', bold: true }
    ]);
  });
  await waitFor(() => expect(typeof finishFirst).toBe('function'));

  let pinnedResult: boolean | undefined = true;
  await act(async () => {
    pinnedResult = await result.current.apply(
      'word-image:rejected',
      [{ type: 'deleteImage', blockId: 'p1', imageId: 'img-1', imageIndex: 0 }],
      'rejected-value',
      { version: 4, digest: '4'.repeat(64) }
    );
  });
  expect(pinnedResult).toBe(false);
  expect(result.current.staged['word-image:rejected']).toBeUndefined();
  expect(result.current.values['word-image:rejected']).toBeUndefined();
  for (let index = 0; index < localStorage.length; index++) {
    const raw = localStorage.getItem(localStorage.key(index)!) ?? '';
    expect(raw).not.toContain('word-image:rejected');
  }

  latest = version(5);
  await act(async () => {
    finishFirst(latest);
    expect(await firstSave).toBe(true);
  });
  expect(result.current.dirty).toBe(false);
  expect(result.current.staged).toEqual({});

  await act(async () => {
    expect(
      await result.current.run('transact', {
        commands: [{ type: 'setElementStyle', elementId: 'e1', italic: true }]
      })
    ).toBe(true);
  });
  expect(savedTransacts[1]).toMatchObject({
    commands: [{ type: 'setElementStyle', elementId: 'e1', italic: true }]
  });
});
