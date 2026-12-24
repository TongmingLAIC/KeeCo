import { describe, expect, test } from 'vitest';
import { TextFormatEngine } from '../../packages/office/src/text-format.js';

const markdown = new TextFormatEngine('markdown');

describe('source format computation', () => {
  test('batches exact replacements against one revision, including long HTML sections', () => {
    const hotel = '<section>' + '酒店介绍🙂'.repeat(80) + '</section>';
    const original = Buffer.from('Day1\n' + hotel + '\nDay2');
    const result = markdown.apply(original, [
      { type: 'replaceSourceText', find: 'Day1', replacement: 'Day2', expectedMatches: 1 },
      {
        type: 'replaceSourceText',
        find: hotel,
        replacement: '<section>远洋宾馆</section>',
        expectedMatches: 1
      },
      { type: 'replaceSourceText', find: 'Day2', replacement: 'Day3', expectedMatches: 1 }
    ]);
    expect(Buffer.from(result.document).toString()).toBe('Day2\n<section>远洋宾馆</section>\nDay3');
    expect(Buffer.from(original).toString()).toBe('Day1\n' + hotel + '\nDay2');
  });

  test('rejects overlapping or mismatched batches without changing the source', () => {
    const original = Buffer.from('abcdef');
    expect(() =>
      markdown.apply(original, [
        { type: 'replaceSourceText', find: 'abc', replacement: 'A', expectedMatches: 1 },
        { type: 'replaceSourceText', find: 'bc', replacement: 'B', expectedMatches: 1 }
      ])
    ).toThrow('overlap');
    expect(() =>
      markdown.apply(original, [
        { type: 'replaceSourceText', find: 'abc', replacement: 'A', expectedMatches: 1 },
        { type: 'replaceSourceText', find: 'missing', replacement: 'B', expectedMatches: 1 }
      ])
    ).toThrow('match count');
    expect(original.toString()).toBe('abcdef');
    expect(
      Buffer.from(
        markdown.apply(original, [
          { type: 'replaceSourceText', find: 'abc', replacement: 'A', expectedMatches: 1 },
          { type: 'replaceSourceText', find: 'def', replacement: 'B', expectedMatches: 1 }
        ]).document
      ).toString()
    ).toBe('AB');
  });
  test('creates a source document and preserves its format identity', () => {
    const created = markdown.create('Notes', '');
    expect(new TextDecoder().decode(created.document)).toBe('\n');
    expect(created.metadata).toMatchObject({ kind: 'markdown', title: 'Notes', state: 'created' });
  });

  test('keeps UTF-16BE, CRLF and untouched bytes through a scalar-indexed patch', () => {
    const original = Buffer.from([
      0xfe, 0xff, 0x00, 0x41, 0x00, 0x0d, 0x00, 0x0a, 0xd8, 0x3d, 0xde, 0x42
    ]);
    const result = markdown.apply(original, [
      {
        type: 'patchSourceRange',
        startCharacter: 3,
        endCharacter: 4,
        expectedText: '🙂',
        replacement: '😀'
      }
    ]);
    expect(Buffer.from(result.document)).toEqual(
      Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x00, 0x0d, 0x00, 0x0a, 0xd8, 0x3d, 0xde, 0x00])
    );
    expect(result.metadata).toMatchObject({ encoding: 'utf-16be', text: 'A\r\n😀' });
  });

  test('rejects stale ranges and edits that split CRLF', () => {
    const content = new TextEncoder().encode('A\r\nB');
    expect(() =>
      markdown.apply(content, [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 1,
          expectedText: 'X',
          replacement: 'Y'
        }
      ])
    ).toThrow();
    expect(() =>
      markdown.apply(content, [
        {
          type: 'patchSourceRange',
          startCharacter: 2,
          endCharacter: 2,
          expectedText: '',
          replacement: 'X'
        }
      ])
    ).toThrow();
  });

  test('returns bounded source windows and a continuation cursor', () => {
    const content = new TextEncoder().encode('a'.repeat(16_000) + 'tail');
    const first = markdown.inspectWindow(content, 0);
    expect(first.metadata).toMatchObject({
      characterCount: 16_004,
      partial: true,
      nextCharacter: 16_000
    });
    const second = markdown.inspectWindow(content, 16_000);
    expect(second.metadata).toMatchObject({ text: 'tail', partial: false, nextCharacter: 16_004 });
  });

  test('searches without returning the source and resolves exact replacement patches', () => {
    const content = new TextEncoder().encode('alpha beta alpha');
    expect(markdown.search(content, 'alpha').metadata).toMatchObject({
      searchOnly: true,
      matchCount: 2,
      replaceable: true,
      matches: [
        { startCharacter: 0, endCharacter: 5 },
        { startCharacter: 11, endCharacter: 16 }
      ]
    });
    const result = markdown.apply(content, [
      { type: 'replaceSourceText', find: 'alpha', replacement: 'A', expectedMatches: 2 }
    ]);
    expect(new TextDecoder().decode(result.document)).toBe('A beta A');
    expect(result.metadata).toMatchObject({ matchCount: 2 });
    expect((result.metadata as { resolvedCommands: unknown[] }).resolvedCommands).toHaveLength(2);
  });

  test('rejects malformed UTF-16 and refuses composition', () => {
    expect(() => markdown.inspect(Uint8Array.from([0xff, 0xfe, 0x00]))).toThrow();
    expect(() => markdown.compose(new TextEncoder().encode('source'), {})).toThrow();
  });
});
