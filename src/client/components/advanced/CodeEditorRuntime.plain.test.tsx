import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OnMount } from './CodeEditor';
import PlainCodeEditorRuntime from './CodeEditorRuntime.plain';

afterEach(cleanup);

it('answers the editor operations the shared pages use from a text area', () => {
  let editor: Parameters<OnMount>[0] | undefined;
  const onChange = vi.fn();
  render(
    <PlainCodeEditorRuntime
      value={'first\nsecond line\nthird'}
      options={{ ariaLabel: 'source', readOnly: false, wordWrap: 'off' }}
      onChange={onChange}
      onMount={(instance) => {
        editor = instance;
      }}
    />
  );
  const area = screen.getByLabelText<HTMLTextAreaElement>('source');
  const model = editor!.getModel()!;

  expect(model.getPositionAt(6)).toEqual({ lineNumber: 2, column: 1 });
  expect(model.getPositionAt(13)).toEqual({ lineNumber: 2, column: 8 });
  expect(model.getOffsetAt({ lineNumber: 3, column: 2 })).toBe(19);
  // A column past the end of its line stays on that line.
  expect(model.getOffsetAt({ lineNumber: 1, column: 99 })).toBe(5);

  editor!.setSelection({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 7 });
  expect([area.selectionStart, area.selectionEnd]).toEqual([6, 12]);
  const selection = editor!.getSelection()!;
  expect(model.getOffsetAt(selection.getStartPosition())).toBe(6);
  expect(model.getOffsetAt(selection.getEndPosition())).toBe(12);

  const moved = vi.fn();
  const subscription = editor!.onDidChangeCursorSelection(moved);
  area.dispatchEvent(new Event('select'));
  subscription.dispose();
  area.dispatchEvent(new Event('select'));
  expect(moved).toHaveBeenCalledTimes(1);

  fireEvent.change(area, { target: { value: 'edited' } });
  expect(onChange).toHaveBeenCalledWith('edited', undefined);
});
