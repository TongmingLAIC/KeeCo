import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeCodeEditor } from './OfficeCodeEditor';

type EditorInstance = {
  getModel: () => {
    getPositionAt: (offset: number) => { lineNumber: number; column: number };
  };
  revealRangeInCenter: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  setSelection: ReturnType<typeof vi.fn>;
  getSelection: () => {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
  };
  onDidChangeCursorSelection: ReturnType<typeof vi.fn>;
};

const hoisted = vi.hoisted(() => {
  const state = {
    instance: null as EditorInstance | null,
    mounted: [] as EditorInstance[],
    selectionListenerDispose: null as ReturnType<typeof vi.fn> | null
  };
  return state;
});

function createEditorInstance(): EditorInstance {
  return {
    getModel: () => ({
      getPositionAt: (offset: number) => ({
        lineNumber: Math.floor(offset / 10) + 1,
        column: (offset % 10) + 1
      })
    }),
    revealRangeInCenter: vi.fn(),
    focus: vi.fn(),
    setSelection: vi.fn(),
    getSelection: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 }),
    onDidChangeCursorSelection: vi.fn(() => {
      hoisted.selectionListenerDispose = vi.fn();
      return { dispose: hoisted.selectionListenerDispose };
    })
  };
}

vi.mock('@keeco/components/advanced/CodeEditor', async () => {
  const { useEffect } = await import('react');
  return {
    default: ({ onMount }: { onMount?: (instance: EditorInstance) => void }) => {
      useEffect(() => {
        const instance = createEditorInstance();
        hoisted.instance = instance;
        hoisted.mounted.push(instance);
        onMount?.(instance);
      }, []);
      return null;
    }
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  hoisted.instance = null;
  hoisted.mounted = [];
  hoisted.selectionListenerDispose = null;
});

const baseProps = {
  documentId: 'source',
  version: 1,
  windowStart: 0,
  name: 'source.txt',
  value: 'source',
  readOnly: false,
  onChange: vi.fn(),
  onSelection: vi.fn()
};

it('reveals a hovered source range without changing selection or focus, then focuses an explicit click', async () => {
  const mounted = render(
    <OfficeCodeEditor {...baseProps} previewRange={{ start: 22, end: 35, sequence: 1 }} />
  );
  await waitFor(() =>
    expect(hoisted.instance?.revealRangeInCenter).toHaveBeenCalledWith({
      startLineNumber: 3,
      startColumn: 3,
      endLineNumber: 4,
      endColumn: 6
    })
  );
  expect(hoisted.instance?.focus).not.toHaveBeenCalled();
  expect(hoisted.instance?.setSelection).not.toHaveBeenCalled();
  mounted.rerender(
    <OfficeCodeEditor {...baseProps} focusRange={{ start: 22, end: 35, sequence: 2 }} />
  );
  await waitFor(() => expect(hoisted.instance?.focus).toHaveBeenCalledOnce());
  expect(hoisted.instance?.setSelection).toHaveBeenCalledWith({
    startLineNumber: 3,
    startColumn: 3,
    endLineNumber: 4,
    endColumn: 6
  });
});

it('reports disposal once on unmount and releases the selection listener', async () => {
  const onDispose = vi.fn();
  const mounted = render(<OfficeCodeEditor {...baseProps} onDispose={onDispose} />);
  await waitFor(() => expect(hoisted.instance).toBeTruthy());
  const selectionDispose = hoisted.selectionListenerDispose;
  expect(selectionDispose).toBeTruthy();
  mounted.unmount();
  expect(selectionDispose).toHaveBeenCalledOnce();
  expect(onDispose).toHaveBeenCalledOnce();
});

it('survives re-entry: a remounted editor gets a fresh instance and disposal stays scoped', async () => {
  const onDispose = vi.fn();
  const first = render(<OfficeCodeEditor {...baseProps} onDispose={onDispose} />);
  await waitFor(() => expect(hoisted.mounted.length).toBe(1));
  first.unmount();
  expect(onDispose).toHaveBeenCalledTimes(1);
  // Re-entry: the second mount must receive its own instance, not the disposed one.
  const second = render(<OfficeCodeEditor {...baseProps} onDispose={onDispose} />);
  await waitFor(() => expect(hoisted.mounted.length).toBe(2));
  expect(hoisted.mounted[0]).not.toBe(hoisted.mounted[1]);
  second.unmount();
  expect(onDispose).toHaveBeenCalledTimes(2);
});
