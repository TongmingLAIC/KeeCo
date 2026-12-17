import { describe, expect, it } from 'vitest';
import { projectFilePathSchema } from '@keeco/contracts';
import { applyFileEdit } from '@keeco/session';

describe('project file edit semantics', () => {
  it('writes replacement metacharacters literally in both modes', () => {
    for (const replacement of ['$&', '$`', "$'", '$$', '前$&后']) {
      for (const all of [false, true]) {
        expect(applyFileEdit('before old after', 'old', replacement, all)).toEqual({
          replacements: 1,
          next: `before ${replacement} after`
        });
      }
    }
  });
  it('replaces a unique anchor, counts occurrences and refuses ambiguity', () => {
    const text = 'const a = 1;\nconst b = 1;\n';
    expect(applyFileEdit(text, 'const a = 1;', 'const a = 2;', false)).toEqual({
      replacements: 1,
      next: 'const a = 2;\nconst b = 1;\n'
    });
    expect(applyFileEdit(text, 'const b = 1', 'const b = 3', false)).toEqual({
      replacements: 1,
      next: 'const a = 1;\nconst b = 3;\n'
    });
    const duplicate = applyFileEdit(text, 'const ', 'let ', false);
    expect(duplicate).toEqual({ error: 'ambiguous', occurrences: 2 });
    expect(applyFileEdit(text, 'const ', 'let ', true)).toEqual({
      replacements: 2,
      next: 'let a = 1;\nlet b = 1;\n'
    });
    expect(applyFileEdit(text, '不存在的锚点', 'x', false)).toEqual({
      error: 'no_match',
      occurrences: 0
    });
    // Overlapping occurrences count individually; replacement stays at the anchor.
    expect(applyFileEdit('aaaa', 'aa', 'b', false)).toEqual({ error: 'ambiguous', occurrences: 3 });
    expect(applyFileEdit('aaaa', 'aa', 'b', true)).toEqual({ replacements: 2, next: 'bb' });
    // Multi-line anchors and unicode content stay byte-faithful.
    expect(applyFileEdit('头\n中\n尾', '\n中\n', '\n中间\n', false)).toEqual({
      replacements: 1,
      next: '头\n中间\n尾'
    });
    // Empty files and empty results are legal replacements.
    expect(applyFileEdit('', 'nothing', 'x', true)).toEqual({ error: 'no_match', occurrences: 0 });
  });

  it('bounds global replacement bytes before allocating the expanded text', () => {
    expect(() => applyFileEdit('a'.repeat(4096), 'a', '中'.repeat(262_144), true)).toThrow(
      expect.objectContaining({ code: 'project_file_too_large' })
    );
  });

  it('accepts workspace-relative paths and rejects escapes and malformed segments', () => {
    const valid = [
      'README.md',
      'src/index.ts',
      '深目录/文件 名.txt',
      'a/b/c/d/e/f/g/h.ts',
      'package.json',
      'src/lib/deep/very/much/ok/fine/yes/more/path/file.ts'
    ];
    for (const path of valid)
      expect(projectFilePathSchema.safeParse(path).success, path).toBe(true);
    const invalid = [
      '',
      '/abs.ts',
      'trailing/',
      '..',
      '../escape.ts',
      'a/../b.ts',
      'a//b.ts',
      'back\\slash.ts',
      '.',
      'a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r.ts',
      'x'.repeat(513),
      'seg\u0000null.ts'
    ];
    for (const path of invalid)
      expect(projectFilePathSchema.safeParse(path).success, JSON.stringify(path)).toBe(false);
  });
});
