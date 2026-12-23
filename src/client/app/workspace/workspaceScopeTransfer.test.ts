import { afterEach, expect, it } from 'vitest';
import { adoptSessionWorkspace } from './workspaceScopeTransfer';
import { readWorkspaceLayout, writeWorkspaceLayout } from './workspaceTabStorage';
import { editorDraftKey } from '@keeco/shared/pluginUI/editorDraftStorage';

afterEach(() => localStorage.clear());
it('preserves tabs, split ratio and local edits when the first message creates a Session', () => {
  const from = 'tenant:owner:session:new',
    to = 'tenant:owner:session:created';
  const layout = {
    tabs: [
      {
        key: 'document:word',
        kind: 'document' as const,
        title: 'Word.docx',
        file: { name: 'Word.docx', documentId: 'word' }
      }
    ],
    active: 'document:word',
    full: false,
    ratio: 0.4
  };
  writeWorkspaceLayout(from, layout);
  localStorage.setItem(
    editorDraftKey(from, 'office:word'),
    '{"version":1,"data":{"draft":"手工输入"}}'
  );
  localStorage.setItem(editorDraftKey('tenant:other:session:new', 'office:other'), 'private');
  adoptSessionWorkspace('tenant:owner', '', 'created');
  expect(readWorkspaceLayout(to)).toEqual({ ...layout, dismissed: [] });
  expect(localStorage.getItem(editorDraftKey(to, 'office:word'))).toContain('手工输入');
  expect(localStorage.getItem(editorDraftKey(to, 'office:other'))).toBeNull();
  writeWorkspaceLayout(to, { ...layout, full: true });
  adoptSessionWorkspace('tenant:owner', '', 'created');
  expect(readWorkspaceLayout(to)?.full).toBe(true);
});
