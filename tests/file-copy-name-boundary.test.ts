import { expect, it } from 'vitest';
import {
  filename,
  runFileOperationWithStore,
  type FileEntry,
  type FileOperationStore
} from '../packages/files/src/operations.js';

it.each([`a.${'x'.repeat(253)}`, `${'a'.repeat(245)}😀bbbb.txt`])(
  'keeps a duplicate name valid at the filename boundary',
  async (name) => {
    const original: FileEntry = { id: 'source', kind: 'attachment', parentId: null, name };
    const store: FileOperationStore = {
      info: async () => original,
      all: async () => [original],
      ancestors: async () => [],
      createFolder: async () => {
        throw new Error('Unexpected folder');
      },
      createDocument: async () => {
        throw new Error('Unexpected document');
      },
      copyFile: async (_, parentId, candidate) => {
        expect(parentId).toBeNull();
        expect(filename.parse(candidate)).toBe(candidate);
        expect(candidate).toContain('副本');
        expect(candidate.isWellFormed()).toBe(true);
        return { id: 'copy', kind: 'attachment' };
      },
      rename: async () => {
        throw new Error('Unexpected rename');
      },
      move: async () => {
        throw new Error('Unexpected move');
      },
      remove: async () => {
        throw new Error('Unexpected remove');
      },
      subtreeDepth: async () => 0
    };
    expect(
      await runFileOperationWithStore(store, { action: 'copy', source: original, parentId: null })
    ).toMatchObject({ id: 'copy' });
  }
);
