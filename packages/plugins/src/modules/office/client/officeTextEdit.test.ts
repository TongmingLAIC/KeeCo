import { describe, expect, it } from 'vitest';
import type { OfficeElement } from '@keeco/shared/api/types/office';
import { officeTextPatch, pptTextCommands } from './officeTextEdit.js';

function element(text: string, paragraphs: Array<{ paragraphId: string; text: string }>) {
  return {
    elementId: 'element-1',
    text,
    paragraphs,
    capability: 'editableVerified'
  } as unknown as OfficeElement;
}

describe('officeTextPatch', () => {
  it('keeps an unchanged middle and replaces only the grapheme that differs', () => {
    expect(officeTextPatch('abc', 'axc')).toEqual({
      range: { startScalar: 1, endScalar: 2 },
      expectedText: 'b',
      text: 'x'
    });
  });
});

describe('pptTextCommands', () => {
  it('edits a single line in place and leaves untouched paragraphs alone', () => {
    const commands = pptTextCommands(
      element('A\nB', [
        { paragraphId: 'p1', text: 'A' },
        { paragraphId: 'p2', text: 'B' }
      ]),
      'A\nC'
    );
    expect(commands).toEqual([
      {
        type: 'replaceTextRange',
        elementId: 'element-1',
        paragraphId: 'p2',
        range: { startScalar: 0, endScalar: 1 },
        expectedText: 'B',
        text: 'C',
        stylePolicy: 'inheritRangeStart',
        allowOverflow: true
      }
    ]);
  });

  it('does not shift onto the wrong paragraph when an earlier one holds a soft break', () => {
    // Paragraph 1 is "A\nB" (a soft break), paragraph 2 is "C". Zipping lines
    // onto paragraph indices would rewrite paragraph 2 as "B".
    const commands = pptTextCommands(
      element('A\nB\nC', [
        { paragraphId: 'p1', text: 'A\nB' },
        { paragraphId: 'p2', text: 'C' }
      ]),
      'A\nB\nZ'
    );
    expect(commands).toEqual([
      {
        type: 'setTextBody',
        elementId: 'element-1',
        stylePolicy: 'preserveRuns',
        expectedText: 'A\nB\nC',
        paragraphs: [
          { runs: [{ text: 'A' }] },
          { runs: [{ text: 'B' }] },
          { runs: [{ text: 'Z' }] }
        ],
        allowOverflow: true
      }
    ]);
  });

  it('does not edit an empty text body into nothing', () => {
    const commands = pptTextCommands(element('', []), 'hello');
    expect(commands).toEqual([
      {
        type: 'setTextBody',
        elementId: 'element-1',
        paragraphs: [{ runs: [{ text: 'hello' }] }],
        allowOverflow: true
      }
    ]);
  });

  it('falls back to a whole-body edit when a newline is added', () => {
    const commands = pptTextCommands(element('AB', [{ paragraphId: 'p1', text: 'AB' }]), 'A\nB');
    expect(commands).toEqual([
      {
        type: 'setTextBody',
        elementId: 'element-1',
        stylePolicy: 'preserveRuns',
        expectedText: 'AB',
        paragraphs: [{ runs: [{ text: 'A' }] }, { runs: [{ text: 'B' }] }],
        allowOverflow: true
      }
    ]);
  });

  it('emits nothing when the text did not change', () => {
    expect(pptTextCommands(element('A', [{ paragraphId: 'p1', text: 'A' }]), 'A')).toEqual([]);
  });
});
