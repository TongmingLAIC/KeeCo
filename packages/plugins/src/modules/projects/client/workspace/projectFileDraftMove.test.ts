import { afterEach, expect, it } from 'vitest';
import { prepareProjectDraftMove } from './projectFileDraftMove';
import { editorDraftKey } from '@keeco/plugins/documents/client/editorDraftStorage';

afterEach(() => localStorage.clear());
function draft(path: string) {
  return JSON.stringify({
    version: 1,
    data: {
      file: { path, digest: 'saved-content', version: 3 },
      saved: 'original',
      text: 'unsaved'
    }
  });
}
it('moves only the current owner subtree, preserves draft contents and can undo a failed server move', () => {
  const old = editorDraftKey('account/session', 'project-file:project:src/a.ts');
  const target = editorDraftKey('account/session', 'project-file:project:lib/a.ts');
  const other = editorDraftKey('another-account', 'project-file:project:src/a.ts');
  localStorage.setItem(old, draft('src/a.ts'));
  localStorage.setItem(other, draft('src/a.ts'));
  const attempt = prepareProjectDraftMove('account/session', 'project', 'src', 'lib');
  expect(JSON.parse(localStorage.getItem(target)!).data).toMatchObject({
    file: { path: 'lib/a.ts' },
    text: 'unsaved',
    saved: 'original'
  });
  expect(localStorage.getItem(old)).not.toBeNull();
  attempt.rollback();
  expect(localStorage.getItem(target)).toBeNull();
  const success = prepareProjectDraftMove('account/session', 'project', 'src', 'lib');
  success.commit();
  expect(localStorage.getItem(old)).toBeNull();
  expect(localStorage.getItem(other)).not.toBeNull();
});
it('refuses to overwrite another recovery draft at the destination', () => {
  const old = editorDraftKey('scope', 'project-file:p:src/a.ts');
  const target = editorDraftKey('scope', 'project-file:p:lib/a.ts');
  localStorage.setItem(old, draft('src/a.ts'));
  localStorage.setItem(target, draft('lib/a.ts'));
  expect(() => prepareProjectDraftMove('scope', 'p', 'src', 'lib')).toThrow('还有未保存草稿');
  expect(localStorage.getItem(old)).toBe(draft('src/a.ts'));
  expect(localStorage.getItem(target)).toBe(draft('lib/a.ts'));
});

it.each(['source', 'destination'])(
  'keeps the source draft when the %s changes during a move',
  (edited) => {
    const old = editorDraftKey('scope', 'project-file:p:src/a.ts');
    const target = editorDraftKey('scope', 'project-file:p:lib/a.ts');
    localStorage.setItem(old, draft('src/a.ts'));
    const attempt = prepareProjectDraftMove('scope', 'p', 'src', 'lib');
    const key = edited === 'source' ? old : target;
    const newer = draft(edited === 'source' ? 'src/a.ts' : 'lib/a.ts').replace(
      'unsaved',
      'newer edit'
    );
    localStorage.setItem(key, newer);
    attempt.commit();
    expect(localStorage.getItem(old)).not.toBeNull();
    expect(localStorage.getItem(key)).toBe(newer);
  }
);
