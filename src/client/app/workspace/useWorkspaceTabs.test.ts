import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useWorkspaceTabs, type SessionTab } from './useWorkspaceTabs';
import type { EditorScopeContinuation } from '@keeco/shared/pluginUI/editorDraftStorage';
import { writeWorkspaceLayout } from './workspaceTabStorage';
const file = (key: string): SessionTab => ({
  key,
  kind: 'project-file',
  title: key,
  projectId: 'project',
  path: key
});
it('keeps a guide when opening elsewhere, switching tabs and restoring a closed tab', () => {
  const { result } = renderHook(() => useWorkspaceTabs('guide-navigation'));
  act(() => result.current.open(file('a')));
  act(() => result.current.newTab());
  const guide = result.current.active!;
  act(() => result.current.open(file('a')));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', guide]);
  act(() => result.current.open(file('b')));
  act(() => result.current.close('b'));
  act(() => result.current.restoreClosed(result.current.lastClosed!));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', guide, 'b']);
  act(() => result.current.select(guide));
  act(() => result.current.open(file('a'), { replaceTab: result.current.captureTarget(guide) }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'b']);
});
it('retains the display mode while hidden and leaves it only when the last content tab closes', () => {
  const { result } = renderHook(() => useWorkspaceTabs('retained-mode'));
  act(() => result.current.open(file('a'), { full: true }));
  act(() => result.current.hide());
  expect(result.current.active).toBeNull();
  expect(result.current.full).toBe(true);
  act(() => result.current.select(result.current.resumeKey!));
  expect(result.current.active).toBe('a');
  expect(result.current.full).toBe(true);
  act(() => result.current.close('a'));
  expect(result.current.full).toBe(false);
});

it('routes a delayed browser open to its originating chooser, not the currently selected guide', () => {
  const { result } = renderHook(() => useWorkspaceTabs('delayed-navigation'));
  act(() => result.current.openTool('browser'));
  const browser = result.current.active!;
  const replaceTab = result.current.captureTarget(browser);
  act(() => result.current.newTab());
  const guide = result.current.active!;
  act(() => result.current.open(file('resource'), { replaceTab }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['resource', guide]);
  expect(result.current.active).toBe('resource');
});

it('rejects a completion from a closed occurrence even when the same chooser has been reopened', () => {
  const { result } = renderHook(() => useWorkspaceTabs('closed-occurrence'));
  act(() => result.current.openTool('browser'));
  const browser = result.current.active!;
  const replaceTab = result.current.captureTarget(browser);
  act(() => result.current.close(browser));
  act(() => result.current.restoreClosed(result.current.lastClosed!));
  expect(result.current.isTargetCurrent(replaceTab)).toBe(false);
  act(() => result.current.open(file('stale-result'), { replaceTab }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([browser]);
  expect(result.current.active).toBe(browser);
});

it('keeps the sole guide, collapses after closing the last content page, then opens a fresh guide', () => {
  const { result } = renderHook(() => useWorkspaceTabs('last-tab'));
  act(() => result.current.newTab());
  const guide = result.current.active!;
  act(() => result.current.closeMany([guide]));
  expect(result.current.active).toBe(guide);
  act(() =>
    result.current.openTool('browser', { replaceTab: result.current.captureTarget(guide) })
  );
  act(() => result.current.close(result.current.active!));
  expect(result.current.active).toBeNull();
  expect(result.current.tabs).toEqual([]);
  act(() => result.current.newTab());
  expect(result.current.tabs.map((tab) => tab.kind)).toEqual(['start']);
  expect(result.current.active).not.toBe(guide);
});
it('opens independent blank browsers and replaces only their own guide', () => {
  const { result } = renderHook(() => useWorkspaceTabs('multiple-browsers'));
  act(() => result.current.openTool('browser'));
  const first = result.current.active!;
  act(() => result.current.newTab());
  const guide = result.current.captureTarget(result.current.active!);
  act(() => result.current.openTool('browser', { replaceTab: guide }));
  expect(result.current.tabs.map((tab) => tab.kind)).toEqual(['browser', 'browser']);
  expect(result.current.active).not.toBe(first);
  expect(result.current.tabs[0]!.key).toBe(first);
});
it('attaches task artifacts without stealing browser focus or reopening a deliberately closed tab', () => {
  const { result } = renderHook(() => useWorkspaceTabs('business-attach'));
  act(() =>
    result.current.open({
      kind: 'interaction-resource',
      key: 'browser',
      title: '浏览器',
      resourceId: 'browser',
      resourceKind: 'browser'
    })
  );
  act(() => result.current.attach(file('analysis')));
  expect(result.current.active).toBe('browser');
  act(() => result.current.attach(file('analysis')));
  expect(result.current.tabs).toHaveLength(2);
  act(() => result.current.close('analysis'));
  act(() => result.current.attach(file('analysis')));
  expect(result.current.tabs).toHaveLength(1);
});
it('keeps document handoff in the original tab and honors edits, selection and dismissal', () => {
  const { result } = renderHook(() => useWorkspaceTabs('write'));
  const stream: SessionTab = {
    key: 'write',
    kind: 'plugin',
    pluginKey: 'office',
    view: 'write',
    version: 1,
    title: '草稿.docx'
  };
  const document = { documentId: 'report', name: '报告.docx' };
  act(() => {
    result.current.open(stream);
    result.current.open(file('other'));
  });
  const finish = () =>
    result.current.replacePluginWithFile(result.current.captureTarget(stream.key), document);
  act(finish);
  expect(result.current.active).toBe('other');
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['document:report', 'other']);
  const editor = result.current.captureTarget('document:report');
  act(() => result.current.open(stream));
  act(finish);
  expect(result.current.active).toBe('document:report');
  expect(result.current.isTargetCurrent(editor)).toBe(true);
  expect(result.current.tabs).toHaveLength(2);
  act(() => result.current.open(stream));
  const closed = result.current.captureTarget(stream.key);
  act(() => result.current.close(stream.key));
  act(() => result.current.restoreClosed(result.current.lastClosed!));
  act(() => result.current.replacePluginWithFile(closed, document));
  expect(result.current.active).toBe(stream.key);
});
it('replaces only an approved preview and preserves pinned or edited files', () => {
  const preview = (key: string): SessionTab => ({ ...file(key), preview: true }) as SessionTab;
  const { result } = renderHook(() => useWorkspaceTabs('preview'));
  act(() => result.current.open(preview('a')));
  act(() => result.current.open(preview('b'), { replacePreviewKey: 'a' }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['b']);
  act(() => result.current.pin('b'));
  // A replacement authorized before typing cannot discard the newly pinned tab.
  act(() => result.current.open(preview('c'), { replacePreviewKey: 'b' }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['b', 'c']);
  act(() => result.current.open(preview('b'), { replacePreviewKey: 'c' }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['b', 'c']);
  expect(result.current.tabs[0]).toMatchObject({ preview: false });
  // A still-loading or recovered editor cannot be replaced; retain its tab.
  act(() => result.current.open(preview('d')));
  expect(result.current.tabs.filter((tab) => tab.kind === 'project-file' && tab.preview)).toEqual([
    preview('d')
  ]);
});
it('restores session resources collapsed on load and return, retaining the last selection and split ratio', () => {
  for (const scope of ['quiet-one', 'quiet-two'])
    writeWorkspaceLayout(scope, { tabs: [file(scope)], active: scope, full: true, ratio: 0.6 });
  const { result, rerender, unmount } = renderHook(
    ({ scope }) => useWorkspaceTabs(scope, true, undefined, false),
    { initialProps: { scope: 'quiet-one' } }
  );
  expect(result.current.active).toBeNull();
  expect(result.current.full).toBe(false);
  expect(result.current.ratio).toBe(0.6);
  expect(result.current.resumeKey).toBe('quiet-one');
  act(() => result.current.select(result.current.resumeKey!));
  expect(result.current.active).toBe('quiet-one');
  rerender({ scope: 'quiet-two' });
  expect(result.current.active).toBeNull();
  expect(result.current.resumeKey).toBe('quiet-two');
  rerender({ scope: 'quiet-one' });
  expect(result.current.active).toBeNull();
  expect(result.current.tabs).toEqual([file('quiet-one')]);
  unmount();
  localStorage.clear();
});
it('reorders existing resources without changing selection, then restores closed resources at their positions', () => {
  const { result } = renderHook(() => useWorkspaceTabs('one'));
  act(() => ['a', 'b', 'c'].forEach((key) => result.current.open(file(key))));
  act(() => result.current.reorder('c', 'a', false));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['c', 'a', 'b']);
  expect(result.current.active).toBe('c');
  act(() => result.current.closeMany(['c', 'b']));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a']);
  act(() => result.current.restoreClosed(result.current.lastClosed!));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'b']);
  act(() => result.current.restoreClosed(result.current.lastClosed!));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['c', 'a', 'b']);
  expect(result.current.lastClosed).toBeUndefined();
});
it('bounds history, deduplicates manual reopen, and never carries history to another session', () => {
  const { result, rerender } = renderHook(({ scope }) => useWorkspaceTabs(scope), {
    initialProps: { scope: 'one' }
  });
  act(() => {
    for (let i = 0; i < 35; i++) {
      result.current.open(file(String(i)));
      result.current.close(String(i));
    }
  });
  expect(result.current.closed).toHaveLength(30);
  const old = result.current.lastClosed!;
  act(() => result.current.open(old.tab));
  expect(result.current.closed.some((item) => item.tab.key === old.tab.key)).toBe(false);
  const restoreOld = result.current.restoreClosed;
  rerender({ scope: 'two' });
  act(() => restoreOld(old));
  // A stale callback from the old scope cannot restore into the new scope.
  expect(result.current.closed).toHaveLength(0);
  expect(result.current.tabs).toHaveLength(0);
});

it('restores the original order after closing every tab, in repeated reopen order', () => {
  const { result } = renderHook(() => useWorkspaceTabs('one'));
  act(() => ['a', 'b', 'c', 'd'].forEach((key) => result.current.open(file(key))));
  act(() => result.current.closeMany(['a', 'b', 'c', 'd']));
  for (let i = 0; i < 4; i++) act(() => result.current.restoreClosed(result.current.lastClosed!));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'b', 'c', 'd']);
});

it('restores position when the existing Office open effect races ahead of history restoration', () => {
  const { result } = renderHook(() => useWorkspaceTabs('one'));
  act(() => ['a', 'b', 'c'].forEach((key) => result.current.open(file(key))));
  act(() => result.current.close('b'));
  const entry = result.current.lastClosed!;
  act(() => result.current.open(entry.tab));
  act(() => result.current.restoreClosed(entry));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'b', 'c']);
});

it('joins an imported attachment to its authoritative document without merging same-name copies', () => {
  const { result } = renderHook(() => useWorkspaceTabs('identity'));
  const imported: SessionTab = {
    key: 'attachment:a',
    kind: 'document',
    title: '同名.docx',
    file: { attachmentId: 'a', name: '同名.docx' }
  };
  const canonical: SessionTab = {
    ...imported,
    key: 'document:d',
    file: { ...imported.file, documentId: 'd' }
  };
  act(() => {
    result.current.open(imported);
    result.current.open(file('middle'));
    result.current.open(canonical);
    result.current.open(imported);
    result.current.open({
      ...canonical,
      key: 'document:copy',
      file: { ...canonical.file, documentId: 'copy', attachmentId: 'b' }
    });
  });
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'document:d',
    'middle',
    'document:copy'
  ]);
  expect(result.current.tabs[0]).toEqual(canonical);
  act(() => result.current.close('document:d'));
  const closed = result.current.lastClosed!;
  act(() => result.current.open(imported));
  act(() => result.current.restoreClosed(closed));
  expect(result.current.tabs.filter((tab) => tab.kind === 'document')).toHaveLength(2);
});

it('keeps live layout through first-send admission when browser storage is unavailable, consuming the handoff once', () => {
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('full');
  });
  const marker: EditorScopeContinuation = { from: 'new', to: 'session', key: 'navigation-1' };
  const { result, rerender } = renderHook(
    ({ scope, continuation }: { scope: string; continuation?: EditorScopeContinuation }) =>
      useWorkspaceTabs(scope, true, continuation, false),
    { initialProps: { scope: 'new' } as { scope: string; continuation?: EditorScopeContinuation } }
  );
  act(() => {
    result.current.open(file('draft'), { full: true });
    result.current.setRatio(0.68);
  });
  rerender({ scope: 'session', continuation: marker });
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['draft']);
  expect(result.current.full).toBe(true);
  expect(result.current.ratio).toBe(0.68);
  rerender({ scope: 'other' });
  expect(result.current.tabs).toHaveLength(0);
  act(() => result.current.open(file('other')));
  rerender({ scope: 'new' });
  act(() => result.current.open(file('unrelated')));
  rerender({ scope: 'session', continuation: marker });
  expect(result.current.tabs).toHaveLength(0);
  storage.mockRestore();
});

it('reuses an empty chooser, replaces it in place, and keeps full view through new and open', () => {
  const { result } = renderHook(() => useWorkspaceTabs('chooser'));
  act(() => result.current.open(file('a'), { full: true }));
  act(() => {
    result.current.newTab();
    result.current.newTab();
  });
  expect(result.current.tabs.map((tab) => tab.kind)).toEqual(['project-file', 'start']);
  expect(result.current.full).toBe(true);
  const start = result.current.active!;
  act(() => result.current.reorder(start, 'a'));
  act(() => result.current.open(file('b'), { replaceTab: result.current.captureTarget(start) }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['b', 'a']);
  expect(result.current.full).toBe(true);
  expect(result.current.lastClosed).toBeUndefined();
  act(() => result.current.newTab());
  act(() =>
    result.current.open(file('a'), {
      replaceTab: result.current.captureTarget(result.current.active!)
    })
  );
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['b', 'a']);
  expect(result.current.active).toBe('a');
});
it('does not add empty tabs to document reopen history and resumes the selected document after hiding', () => {
  const { result } = renderHook(() => useWorkspaceTabs('resume'));
  act(() => {
    result.current.open(file('a'));
    result.current.open(file('b'));
  });
  act(() => result.current.select('a'));
  act(() => result.current.hide());
  expect(result.current.resumeKey).toBe('a');
  act(() => result.current.select(result.current.resumeKey!));
  expect(result.current.active).toBe('a');
  act(() => result.current.newTab());
  act(() => result.current.close(result.current.active!));
  expect(result.current.lastClosed).toBeUndefined();
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'b']);
  act(() => result.current.closeMany(['a', 'b']));
  expect(result.current.active).toBeNull();
  expect(result.current.resumeKey).toBeUndefined();
});

it('restores the original Office tab position when the document host already reopened it at the end', () => {
  const { result } = renderHook(() => useWorkspaceTabs('office-reopen'));
  const word: SessionTab = {
    key: 'document:word',
    kind: 'document',
    title: 'word.docx',
    file: { name: 'word.docx', documentId: 'word' }
  };
  act(() => {
    result.current.open(word);
    result.current.open(file('slides'));
  });
  act(() => result.current.close(word.key));
  const closed = result.current.lastClosed!;
  act(() => result.current.open(word));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['slides', word.key]);
  act(() => result.current.restoreClosed(closed));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([word.key, 'slides']);
  expect(result.current.active).toBe(word.key);
});

it('ignores delayed tab operations after switching sessions, even after returning to the original session', () => {
  const { result, rerender } = renderHook(({ scope }) => useWorkspaceTabs(scope, true), {
    initialProps: { scope: 'async-old' }
  });
  act(() => {
    result.current.open(file('shared'));
    result.current.open(file('second'));
    result.current.open(file('closed'));
    result.current.close('closed');
  });
  const stale = result.current;
  rerender({ scope: 'async-new' });
  act(() => {
    result.current.open(file('shared'), { full: true });
    result.current.open(file('second'));
    result.current.setRatio(0.65);
  });
  const invokeStale = () => {
    stale.open(file('late'));
    stale.newTab();
    stale.openTool('changes');
    stale.select('shared');
    stale.rename('shared', 'outdated');
    stale.reorder('second', 'shared');
    stale.hide();
    stale.hideIfActive('second');
    stale.close('shared');
    stale.closeMany(['second']);
    stale.restoreClosed(stale.lastClosed!);
    stale.setRatio(0.2);
    stale.toggleFull();
  };
  const before = result.current;
  expect(stale.isCurrent()).toBe(false);
  expect(before.isCurrent()).toBe(true);
  act(invokeStale);
  expect(result.current.tabs).toEqual(before.tabs);
  expect(result.current.active).toBe(before.active);
  expect(result.current.full).toBe(true);
  expect(result.current.ratio).toBe(0.65);
  rerender({ scope: 'async-old' });
  const restored = result.current;
  expect(stale.isCurrent()).toBe(false);
  expect(restored.isCurrent()).toBe(true);
  act(invokeStale);
  expect(result.current.tabs).toEqual(restored.tabs);
  expect(result.current.active).toBe(restored.active);
  expect(result.current.full).toBe(restored.full);
  expect(result.current.ratio).toBe(restored.ratio);
  act(() => result.current.open(file('current')));
  expect(result.current.active).toBe('current');
  localStorage.clear();
});

it('invalidates async tab actions when the workspace unmounts', () => {
  const { result, unmount } = renderHook(() => useWorkspaceTabs('unmounted'));
  const current = result.current;
  expect(current.isCurrent()).toBe(true);
  unmount();
  expect(current.isCurrent()).toBe(false);
});

it('retargets all tabs in a moved directory while preserving order, selection and unrelated projects', () => {
  const { result } = renderHook(() => useWorkspaceTabs('relocate'));
  const tabs: SessionTab[] = [
    file('src/a.ts'),
    file('src/sub/b.ts'),
    { ...file('src/other.ts'), projectId: 'other' } as SessionTab
  ];
  act(() => tabs.forEach((tab) => result.current.open(tab)));
  act(() => result.current.select('src/sub/b.ts'));
  act(() => result.current.relocateTabs('project-file', 'project', 'src', 'lib'));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'project-file:project:lib/a.ts',
    'project-file:project:lib/sub/b.ts',
    'src/other.ts'
  ]);
  expect(result.current.active).toBe('project-file:project:lib/sub/b.ts');
  expect(result.current.tabs[1]).toMatchObject({ path: 'lib/sub/b.ts', title: 'b.ts' });
});

it('restores a project browser tab and reselects it without duplicating file editors', () => {
  const scope = 'project-browser-tabs';
  const tree: SessionTab = {
    key: 'project-files:p',
    kind: 'project-files',
    title: '项目 · 文件',
    projectId: 'p'
  };
  const first = renderHook(() => useWorkspaceTabs(scope, true));
  act(() => first.result.current.open(tree));
  act(() => first.result.current.open(file('main.ts')));
  act(() => first.result.current.open(tree));
  expect(first.result.current.tabs).toHaveLength(2);
  first.unmount();
  const restored = renderHook(() => useWorkspaceTabs(scope, true));
  expect(restored.result.current.active).toBe(tree.key);
  expect(restored.result.current.tabs).toEqual([tree, file('main.ts')]);
  act(() => restored.result.current.close(tree.key));
  expect(restored.result.current.tabs).toEqual([file('main.ts')]);
  restored.unmount();
  localStorage.clear();
});

it('restores a browser at its previous position with a newly launched resource identity', () => {
  const { result } = renderHook(() => useWorkspaceTabs('relaunch-browser'));
  const old: SessionTab = {
    key: 'interaction:old',
    kind: 'interaction-resource',
    resourceId: 'old',
    resourceKind: 'browser',
    title: 'Page',
    url: 'https://example.test/'
  };
  act(() => result.current.open(old));
  act(() => result.current.open(file('next')));
  act(() => result.current.close(old.key));
  const entry = result.current.lastClosed!;
  const replacement: SessionTab = { ...old, key: 'interaction:new', resourceId: 'new' };
  act(() => result.current.restoreClosed(entry, replacement));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['interaction:new', 'next']);
  expect(result.current.active).toBe('interaction:new');
  expect(result.current.lastClosed).toBeUndefined();
});

it('does not offer a terminated terminal as a reopenable tab', () => {
  const { result } = renderHook(() => useWorkspaceTabs('terminated-terminal'));
  act(() =>
    result.current.open({
      key: 'resource:terminal:one',
      kind: 'resource',
      provider: 'terminal',
      resourceId: 'one',
      version: 1,
      title: 'zsh'
    })
  );
  act(() => result.current.close('resource:terminal:one'));
  expect(result.current.lastClosed).toBeUndefined();
  expect(result.current.tabs).toEqual([]);
});

it('restores a browser in place and preserves subsequent tab and dismissal choices', () => {
  const browser = (id: string): SessionTab => ({
    key: 'interaction:' + id,
    kind: 'interaction-resource',
    resourceKind: 'browser',
    resourceId: id,
    title: '新闻'
  });
  const { result } = renderHook(() => useWorkspaceTabs('restore-browser'));
  act(() => result.current.open(browser('old')));
  act(() => result.current.open(file('analysis')));
  act(() => result.current.attach(browser('next'), 'background'));
  act(() => result.current.attach(browser('next'), 'background', 'interaction:old'));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['interaction:next', 'analysis']);
  expect(result.current.active).toBe('analysis');
  act(() => result.current.close('interaction:next'));
  act(() => result.current.attach(browser('last'), 'foreground', 'interaction:next'));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['analysis']);
});
