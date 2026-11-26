import { describe, expect, it } from 'vitest';
import { sourceEditorText, sourceTextSelection, sourceWindowPatch } from './sourceTextPatch';

describe('source text editing', () => {
  it('maps textarea LF offsets back to CRLF source scalars', () => {
    const before = 'A\r\nB\r\n';
    expect(sourceEditorText(before)).toBe('A\nB\n');
    expect(sourceWindowPatch(before, 'A\n字\n', 100)).toEqual({
      type: 'patchSourceRange',
      startCharacter: 103,
      endCharacter: 104,
      expectedText: 'B',
      replacement: '字'
    });
  });

  it('uses a nearby original line ending for inserted lines', () => {
    expect(sourceWindowPatch('A\r\nB', 'A\nNEW\nB', 0)).toEqual({
      type: 'patchSourceRange',
      startCharacter: 3,
      endCharacter: 3,
      expectedText: '',
      replacement: 'NEW\r\n'
    });
  });

  it('keeps grapheme boundaries and supports unchanged windows', () => {
    expect(sourceWindowPatch('A👩‍💻B', 'A👨‍💻B', 12)).toEqual({
      type: 'patchSourceRange',
      startCharacter: 13,
      endCharacter: 16,
      expectedText: '👩‍💻',
      replacement: '👨‍💻'
    });
    expect(sourceWindowPatch('A\r\nB', 'A\nB', 0)).toBeUndefined();
  });

  it('maps a selected CRLF and emoji to exact original-source scalars', () => {
    expect(sourceTextSelection('A\r\n👩‍💻B', 20, 1, 7)).toEqual({
      startCharacter: 21,
      endCharacter: 26,
      text: '\n👩‍💻'
    });
    expect(sourceTextSelection('A\r\nB', 0, 1, 1)).toBeUndefined();
    expect(sourceTextSelection('A😀B', 0, 1, 2)).toBeUndefined();
  });
});

it('uses the line ending next to an insertion in a mixed-ending source', () => {
  expect(sourceWindowPatch('Header\r\nfirst\nlast', 'Header\nfirst\nadded\nlast', 0)).toEqual({
    type: 'patchSourceRange',
    startCharacter: 14,
    endCharacter: 14,
    expectedText: '',
    replacement: 'added\n'
  });
});
