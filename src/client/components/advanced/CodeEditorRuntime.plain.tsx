import type { EditorProps, OnMount } from '@monaco-editor/react';
import { useEffect, useRef } from 'react';
import './CodeEditorRuntime.plain.css';

interface Position {
  lineNumber: number;
  column: number;
}
interface Range {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

function positionAt(text: string, offset: number): Position {
  const before = text.slice(0, Math.max(0, Math.min(offset, text.length)));
  return {
    lineNumber: before.split('\n').length,
    column: before.length - before.lastIndexOf('\n')
  };
}

function offsetAt(text: string, { lineNumber, column }: Position): number {
  let start = 0;
  for (let line = 1; line < lineNumber; line += 1) {
    const next = text.indexOf('\n', start);
    if (next < 0) return text.length;
    start = next + 1;
  }
  const end = text.indexOf('\n', start);
  return Math.min(start + Math.max(0, column - 1), end < 0 ? text.length : end);
}

/** The editor operations the shared pages call, answered by a text area. */
function editorHandle(area: HTMLTextAreaElement) {
  const offsets = (range: Range) =>
    [
      offsetAt(area.value, { lineNumber: range.startLineNumber, column: range.startColumn }),
      offsetAt(area.value, { lineNumber: range.endLineNumber, column: range.endColumn })
    ] as const;
  return {
    focus: () => area.focus(),
    getModel: () => ({
      getPositionAt: (offset: number) => positionAt(area.value, offset),
      getOffsetAt: (position: Position) => offsetAt(area.value, position)
    }),
    getSelection: () => {
      const start = positionAt(area.value, area.selectionStart);
      const end = positionAt(area.value, area.selectionEnd);
      return {
        startLineNumber: start.lineNumber,
        startColumn: start.column,
        endLineNumber: end.lineNumber,
        endColumn: end.column,
        getStartPosition: () => start,
        getEndPosition: () => end
      };
    },
    setSelection: (range: Range) => area.setSelectionRange(...offsets(range)),
    revealRangeInCenter: (range: Range) => {
      const lineHeight = Number.parseFloat(getComputedStyle(area).lineHeight) || 0;
      area.scrollTop = Math.max(
        0,
        (range.startLineNumber - 1) * lineHeight - area.clientHeight / 2
      );
    },
    onDidChangeCursorSelection: (listener: () => void) => {
      const events = ['select', 'keyup', 'pointerup'] as const;
      for (const event of events) area.addEventListener(event, listener);
      return {
        dispose: () => {
          for (const event of events) area.removeEventListener(event, listener);
        }
      };
    },
    trigger: (_source: string, action: string) => {
      if (action !== 'undo' && action !== 'redo') return;
      area.focus();
      document.execCommand(action);
    }
  };
}

/** A plain-text engine for hosts that do not ship Monaco. */
export default function PlainCodeEditorRuntime({
  value,
  defaultValue,
  options,
  onChange,
  onMount
}: EditorProps) {
  const area = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(onMount);
  mounted.current = onMount;
  useEffect(() => {
    if (!area.current) return;
    // Callers type the handle as Monaco's editor and use the operations above.
    mounted.current?.(
      editorHandle(area.current) as unknown as Parameters<OnMount>[0],
      undefined as unknown as Parameters<OnMount>[1]
    );
  }, []);
  return (
    <textarea
      ref={area}
      className="code-editor-plain"
      aria-label={options?.ariaLabel}
      readOnly={options?.readOnly}
      wrap={options?.wordWrap === 'off' ? 'off' : 'soft'}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      style={{ tabSize: options?.tabSize }}
      {...(value === undefined ? { defaultValue } : { value })}
      onChange={(event) =>
        onChange?.(event.target.value, undefined as unknown as Parameters<typeof onChange>[1])
      }
    />
  );
}
