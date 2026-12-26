import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useWorkspaceTabs, type SessionTab } from './useWorkspaceTabs';
import type { EditorSubTab, BrowserSubTab, TerminalSubTab } from './workspaceTabStorage';
import type { EditorScopeContinuation } from '@keeco/plugins/documents/client/editorDraftStorage';
import { writeWorkspaceLayout } from './workspaceTabStorage';
const file = (key: string): EditorSubTab => ({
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
  // Nested files render grouped at the editor container position; the restore still
  // reinserts the closed file right after its former container neighbor.
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'b', guide]);
  expect(result.current.containers?.editor?.subTabs.map((tab) => tab.key)).toEqual(['a', 'b']);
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
it('focuses the shared browser launch page instead of stacking blank browsers', () => {
  const { result } = renderHook(() => useWorkspaceTabs('multiple-browsers'));
  act(() => result.current.openTool('browser'));
  const first = result.current.active!;
  expect(first).toBe('browser');
  act(() => result.current.newTab());
  const guide = result.current.captureTarget(result.current.active!);
  act(() => result.current.openTool('browser', { replaceTab: guide }));
  expect(result.current.tabs.map((tab) => tab.kind)).toEqual(['browser']);
  expect(result.current.active).toBe(first);
  expect(result.current.containers?.browser?.subTabs.map((tab) => tab.key)).toEqual(['browser']);
  act(() => result.current.openTool('browser'));
  expect(result.current.tabs.map((tab) => tab.kind)).toEqual(['browser']);
  expect(result.current.active).toBe(first);
});
it('opens new browser windows from the plus control and reuses a blank launch page', () => {
  const { result } = renderHook(() => useWorkspaceTabs('browser-plus'));
  act(() => result.current.openBrowserTab());
  const launch = result.current.active!;
  expect(result.current.containers?.browser?.subTabs.map((tab) => tab.key)).toEqual([launch]);
  // A blank launch page is focused instead of stacking another empty window.
  act(() => result.current.openBrowserTab());
  expect(result.current.containers?.browser?.subTabs.map((tab) => tab.key)).toEqual([launch]);
  // Navigating the launch page retires it; the next plus creates another window.
  act(() =>
    result.current.open(browserPage('news'), {
      replaceTab: result.current.captureTarget(launch)
    })
  );
  act(() => result.current.openBrowserTab());
  const keys = result.current.containers?.browser?.subTabs.map((tab) => tab.key);
  expect(keys).toHaveLength(2);
  expect(keys).toContain('interaction:news');
  expect(keys).not.toContain(launch);
  expect(result.current.topTabs.map((tab) => tab.key)).toContain('browser-container');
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
  // A deliberately closed file stays dismissed; the kept files main tab remains.
  act(() => result.current.attach(file('analysis')));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['browser', 'editor-container']);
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
  // The guide's replacement appends at the right end, not at the guide's slot.
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'b']);
  expect(result.current.full).toBe(true);
  expect(result.current.lastClosed).toBeUndefined();
  act(() => result.current.newTab());
  act(() =>
    result.current.open(file('a'), {
      replaceTab: result.current.captureTarget(result.current.active!)
    })
  );
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'b']);
  expect(result.current.active).toBe('a');
});
it('appends a guide-launched tool at the right end while other tabs keep their order', () => {
  const { result } = renderHook(() => useWorkspaceTabs('guide-launch'));
  act(() => result.current.newTab());
  const guide = result.current.active!;
  act(() => result.current.open(file('a')));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([guide, 'a']);
  act(() =>
    result.current.openTool('changes', { replaceTab: result.current.captureTarget(guide) })
  );
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'changes']);
  expect(result.current.active).toBe('changes');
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
  // The kept files main tab takes the selection: closing the last file lands on
  // its empty state instead of hiding the workspace.
  expect(result.current.active).toBe('editor-container');
  expect(result.current.resumeKey).toBe('editor-container');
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
  // A stored tree page folds into the kept files container on read; the file
  // and its selection resolve through the container's own nested selection.
  expect(restored.result.current.active).toBe('main.ts');
  expect(restored.result.current.tabs.map((tab) => tab.key)).toEqual(['main.ts']);
  expect(restored.result.current.containers?.editor?.subTabs.map((tab) => tab.key)).toEqual([
    'main.ts'
  ]);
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
  const browser = (id: string): BrowserSubTab => ({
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

const terminalTab = (id: string): TerminalSubTab => ({
  key: `resource:terminal:${id}`,
  kind: 'resource',
  provider: 'terminal',
  resourceId: id,
  version: 1,
  title: 'zsh'
});
const browserPage = (id: string, url?: string): BrowserSubTab => ({
  key: `interaction:${id}`,
  kind: 'interaction-resource',
  title: '新闻',
  resourceId: id,
  resourceKind: 'browser',
  ...(url ? { url } : {})
});

it('projects container sub tabs as the flat tab list and routes legacy writes onto them', () => {
  const { result } = renderHook(() => useWorkspaceTabs('nested-projection'));
  act(() => {
    result.current.openSub(file('a'));
    result.current.attachSub(browserPage('web'), 'background');
  });
  // The projection shows both nested tabs exactly like flat v1 tabs.
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'interaction:web']);
  expect(result.current.containers?.editor?.subTabs.map((tab) => tab.key)).toEqual(['a']);
  expect(result.current.containers?.browser?.subTabs.map((tab) => tab.key)).toEqual([
    'interaction:web'
  ]);
  expect(result.current.active).toBe('a');
  // A data-layer sub close removes the tab from the projected strip; the emptied
  // files container stays: it is the kept empty surface until its main tab is
  // closed explicitly (browser and terminal containers drain instead).
  act(() => result.current.closeSub('a'));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'interaction:web',
    'editor-container'
  ]);
  expect(result.current.containers?.editor?.subTabs).toEqual([]);
  // The legacy UI close of a projected tab lands on the matching sub tab.
  act(() => result.current.selectSub('interaction:web'));
  expect(result.current.active).toBe('interaction:web');
  act(() => result.current.close('interaction:web'));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['editor-container']);
  // The emptied browser container drains with its placeholder: no invisible
  // zombie shell survives for a later attach to resurrect as a surprise tab.
  // The kept files container is the exception and stays on the strip.
  expect(result.current.containers?.browser).toBeUndefined();
  // A deliberately closed browser sub page stays dismissed against background discovery.
  act(() => result.current.attachSub(browserPage('web')));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['editor-container']);
  act(() => result.current.openSub(browserPage('web')));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'editor-container',
    'interaction:web'
  ]);
  act(() => result.current.updateSubLocation('interaction:web', 'https://example.test/'));
  expect(result.current.containers?.browser?.subTabs[0]).toMatchObject({
    url: 'https://example.test/'
  });
  act(() => result.current.closeManySub(['interaction:web']));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['editor-container']);
});

it('keeps the files main tab after the last file closes; only its own close removes it', () => {
  const { result } = renderHook(() => useWorkspaceTabs('files-tab-persists'));
  act(() => {
    result.current.openSub(file('a'));
    result.current.openSub(file('b'));
  });
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual(['editor-container']);
  act(() => result.current.closeSub('a'));
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual(['editor-container']);
  act(() => result.current.closeSub('b'));
  // The emptied container keeps its placeholder, its empty state selection and
  // the flat truthy selection for legacy callers.
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual(['editor-container']);
  expect(result.current.topActive).toBe('editor-container');
  expect(result.current.active).toBe('editor-container');
  expect(result.current.containers?.editor).toEqual({
    subTabs: [],
    activeSub: null,
    tree: {},
    terminalPanel: { open: false, subTabs: [], activeSub: null }
  });
  // Reopening a file lands back inside the kept container.
  act(() => result.current.openSub(file('c')));
  expect(result.current.containers?.editor?.subTabs.map((tab) => tab.key)).toEqual(['c']);
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual(['editor-container']);
  // Routed content always re-anchors its container, so the explicit close only
  // removes the kept surface once it carries no content again.
  act(() => result.current.closeSub('c'));
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual(['editor-container']);
  // Only the explicit main-tab close (clearContainer) removes the kept surface.
  act(() => result.current.clearContainer('editor'));
  expect(result.current.containers?.editor).toBeUndefined();
  expect(result.current.topTabs).toEqual([]);
});

it('creates each container lazily exactly once; the ensured files container keeps its placeholder', () => {
  const { result } = renderHook(() => useWorkspaceTabs('lazy-containers'));
  // Browser/terminal containers keep no empty surface: ensuring one without
  // content leaves no shell in the layout or on the strip.
  act(() => result.current.ensureContainer('browser'));
  expect(result.current.containers?.browser).toBeUndefined();
  expect(result.current.tabs).toEqual([]);
  act(() => result.current.ensureContainer('editor'));
  expect(result.current.containers?.editor).toEqual({
    subTabs: [],
    activeSub: null,
    tree: {},
    terminalPanel: { open: false, subTabs: [], activeSub: null }
  });
  act(() => result.current.openTool('browser'));
  // The ensured-but-empty files container keeps its placeholder on the strip.
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['editor-container', 'browser']);
  expect(result.current.containers?.browser?.subTabs.map((tab) => tab.key)).toEqual(['browser']);
  expect(result.current.containers?.browser?.activeSub).toBe('browser');
  // Selecting a top-level tab keeps the per-container selection for the return trip.
  act(() => result.current.open(file('a')));
  act(() => result.current.select('a'));
  act(() => result.current.selectSub('browser'));
  expect(result.current.active).toBe('browser');
});

it('lists the nested tabs a container close would dismiss without closing anything', () => {
  const { result } = renderHook(() => useWorkspaceTabs('container-close'));
  expect(result.current.closeContainer('editor-container')).toBeUndefined();
  act(() => {
    result.current.openSub(file('a'));
    result.current.openSub(terminalTab('t1'));
    result.current.openSub(browserPage('web'));
  });
  const editorPending = result.current.closeContainer('editor-container');
  expect(editorPending?.container).toBe('editor');
  expect(editorPending?.keys).toEqual(['a']);
  const terminalPending = result.current.closeContainer('terminal-container');
  expect(terminalPending?.container).toBe('terminal');
  expect(terminalPending?.keys).toEqual(['resource:terminal:t1']);
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'a',
    'resource:terminal:t1',
    'interaction:web'
  ]);
  const browserPending = result.current.closeContainer('browser-container');
  expect(browserPending?.keys).toEqual(['interaction:web']);
  expect(result.current.closeContainer('missing')).toBeUndefined();
});

it('routes terminal resources into the terminal container and selects it on the top strip', () => {
  const { result } = renderHook(() => useWorkspaceTabs('terminal-container'));
  act(() => result.current.open(file('a')));
  act(() => result.current.open(terminalTab('t1')));
  expect(result.current.containers?.terminal).toEqual({
    subTabs: [terminalTab('t1')],
    activeSub: 'resource:terminal:t1'
  });
  // Legacy dock stays empty; the terminal owns a full top-level container.
  expect(result.current.containers?.editor?.terminalPanel).toMatchObject({
    open: false,
    subTabs: []
  });
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual([
    'editor-container',
    'terminal-container'
  ]);
  expect(result.current.topActive).toBe('terminal-container');
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'resource:terminal:t1']);
  act(() => result.current.close('resource:terminal:t1'));
  // Terminated terminals never enter the reopenable history.
  expect(result.current.lastClosed).toBeUndefined();
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a']);
  // The emptied container drains with its placeholder instead of lingering.
  expect(result.current.containers?.terminal).toBeUndefined();
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual(['editor-container']);
});

it('drains the terminal container after close-all so no zombie placeholder or shell remains', () => {
  const { result } = renderHook(() => useWorkspaceTabs('terminal-close-all'));
  act(() => {
    result.current.openSub(terminalTab('t1'));
    result.current.openSub(terminalTab('t2'));
  });
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual(['terminal-container']);
  // The container close-all confirm path: batch-close every sub tab, then the
  // container itself; nothing may remain for a later attach to resurrect.
  act(() => result.current.closeManySub(['resource:terminal:t1', 'resource:terminal:t2']));
  expect(result.current.tabs).toEqual([]);
  expect(result.current.topTabs).toEqual([]);
  expect(result.current.containers?.terminal).toBeUndefined();
  // A later attach starts a fresh container; a background attach stays background.
  act(() => result.current.attachSub(terminalTab('t3'), 'background'));
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual(['terminal-container']);
  expect(result.current.active).toBeNull();
});

it('keeps nested reordering inside one container list and rejects cross-container moves', () => {
  const { result } = renderHook(() => useWorkspaceTabs('nested-reorder'));
  act(() => {
    result.current.openSub(file('a'));
    result.current.openSub(file('b'));
    result.current.openSub(terminalTab('t1'));
    result.current.openSub(browserPage('web'));
  });
  act(() => result.current.reorderSub('b', 'a'));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'b',
    'a',
    'resource:terminal:t1',
    'interaction:web'
  ]);
  act(() => result.current.reorderSub('a', 'resource:terminal:t1'));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'b',
    'a',
    'resource:terminal:t1',
    'interaction:web'
  ]);
  act(() => {
    result.current.reorderSub('interaction:web', 'a');
    result.current.reorderSub('a', 'interaction:web');
  });
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'b',
    'a',
    'resource:terminal:t1',
    'interaction:web'
  ]);
  // The legacy flat reorder keeps working across the projection boundary.
  act(() => result.current.reorder('interaction:web', 'b'));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual([
    'interaction:web',
    'b',
    'a',
    'resource:terminal:t1'
  ]);
});

it('restores a closed nested tab into its container with the recorded flat coordinates', () => {
  const { result } = renderHook(() => useWorkspaceTabs('nested-restore'));
  act(() => result.current.open(file('a')));
  act(() => result.current.open(browserPage('web')));
  act(() => result.current.close('interaction:web'));
  const entry = result.current.lastClosed!;
  expect(entry.container).toBe('browser');
  act(() => result.current.restoreClosedSub(entry, browserPage('next')));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'interaction:next']);
  expect(result.current.containers?.browser?.subTabs.map((tab) => tab.key)).toEqual([
    'interaction:next'
  ]);
  expect(result.current.lastClosed).toBeUndefined();
});

it('exposes the raw nested strip and updates dock and terminal panel layout', () => {
  const { result } = renderHook(() => useWorkspaceTabs('nested-layout'));
  act(() => {
    result.current.openSub(file('a'));
    result.current.openSub(terminalTab('t1'));
  });
  // The raw strip carries each container placeholder; the projection stays flat.
  expect(result.current.topTabs.map((tab) => tab.key)).toEqual([
    'editor-container',
    'terminal-container'
  ]);
  expect(result.current.topActive).toBe('terminal-container');
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'resource:terminal:t1']);
  act(() => result.current.setEditorTree({ width: 360, collapsed: true }));
  expect(result.current.containers?.editor?.tree).toEqual({ width: 360, collapsed: true });
  // Invalid width is ignored; the collapsed flag still lands.
  act(() => result.current.setEditorTree({ width: -40 }));
  expect(result.current.containers?.editor?.tree).toEqual({ width: 360, collapsed: true });
  act(() => result.current.setTerminalPanel({ height: 200 }));
  // Terminals live in their own container; the legacy dock only opens explicitly.
  expect(result.current.containers?.editor?.terminalPanel).toMatchObject({
    open: false,
    height: 200
  });
  act(() => result.current.setTerminalPanel({ open: true }));
  expect(result.current.containers?.editor?.terminalPanel?.open).toBe(true);
  act(() => result.current.setTerminalPanel({ open: false }));
  expect(result.current.containers?.editor?.terminalPanel?.open).toBe(false);
  expect(result.current.containers?.editor?.terminalPanel?.height).toBe(200);
  act(() => result.current.setEditorTree({ collapsed: false }));
  expect(result.current.containers?.editor?.tree).toEqual({ width: 360, collapsed: false });
});

it('selects a container placeholder and keeps its nested selection on return', () => {
  const { result } = renderHook(() => useWorkspaceTabs('container-select'));
  act(() => result.current.openTool('browser'));
  act(() => result.current.openSub(file('a')));
  act(() => result.current.select('editor-container'));
  expect(result.current.topActive).toBe('editor-container');
  expect(result.current.active).toBe('a');
  act(() => result.current.select('browser-container'));
  expect(result.current.topActive).toBe('browser-container');
  expect(result.current.active).toBe('browser');
  act(() => result.current.selectSub('a'));
  expect(result.current.topActive).toBe('editor-container');
  expect(result.current.active).toBe('a');
});

it('reveals a collapsed file tree once when a project file tab opens', () => {
  const { result } = renderHook(() => useWorkspaceTabs('tree-reveal'));
  act(() => result.current.openSub(file('a')));
  act(() => result.current.setEditorTree({ collapsed: true }));
  expect(result.current.containers?.editor?.tree.collapsed).toBe(true);
  act(() => result.current.open(file('b')));
  expect(result.current.containers?.editor?.tree.collapsed).toBe(false);
  // Only the open event re-expands: the user's own collapse stays put.
  act(() => result.current.setEditorTree({ collapsed: true }));
  expect(result.current.containers?.editor?.tree.collapsed).toBe(true);
  act(() => result.current.openSub(terminalTab('t1')));
  expect(result.current.containers?.editor?.tree.collapsed).toBe(true);
});

it('forgets a tab silently: no closed or dismissed record can resurrect it', () => {
  const { result } = renderHook(() => useWorkspaceTabs('forget-kee'));
  act(() => result.current.open(file('a')));
  act(() => result.current.open({ key: 'kee', kind: 'kee', title: 'KeeBot' }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'kee']);
  act(() => result.current.forget(['kee']));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a']);
  // The selection moves on instead of pointing at the removed tab.
  expect(result.current.active).toBe('a');
  expect(result.current.lastClosed).toBeUndefined();
});

it('drops a stored kee descriptor when the scope cannot host the tab', () => {
  writeWorkspaceLayout('kee-residue', {
    tabs: [
      { key: 'tool', kind: 'changes', title: '产物与变更' },
      { key: 'kee', kind: 'kee', title: 'KeeBot', view: 'overview' }
    ],
    active: 'kee',
    full: false
  });
  const resident = renderHook(() => useWorkspaceTabs('kee-residue', true, undefined, true, true));
  expect(resident.result.current.tabs.map((tab) => tab.key)).toEqual(['tool', 'kee']);
  expect(resident.result.current.active).toBe('kee');
  const visitor = renderHook(() => useWorkspaceTabs('kee-residue', true, undefined, true, false));
  expect(visitor.result.current.tabs.map((tab) => tab.key)).toEqual(['tool']);
  expect(visitor.result.current.active).toBe('tool');
});

it('resets the strip to a fresh layout carrying only the given tabs', () => {
  const { result } = renderHook(() => useWorkspaceTabs('panel-reset'));
  act(() => result.current.open(file('a')));
  act(() => result.current.open({ key: 'kee', kind: 'kee', title: 'KeeBot' }));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['a', 'kee']);
  act(() => result.current.reset([{ key: 'kee', kind: 'kee', title: 'KeeBot' }]));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['kee']);
  expect(result.current.active).toBe('kee');
  expect(result.current.closed).toEqual([]);
  // A fresh layout keeps the strip editable: a later open appends normally.
  act(() => result.current.open(file('b')));
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['kee', 'b']);
});

it('widens the default split for main panel tabs while a dragged ratio keeps priority', () => {
  const { result } = renderHook(() => useWorkspaceTabs('main-panel-ratio'));
  act(() =>
    result.current.open({
      key: 'market',
      kind: 'market',
      title: '能力市场',
      category: 'plugins'
    })
  );
  expect(result.current.ratio).toBe(0.6);
  act(() => result.current.setRatio(0.5));
  expect(result.current.ratio).toBe(0.5);
  act(() => result.current.openTool('changes'));
  expect(result.current.ratio).toBe(0.5);
  act(() => result.current.setRatio(undefined));
  expect(result.current.ratio).toBeUndefined();
  act(() =>
    result.current.open({ key: 'materials', kind: 'materials', title: '资料', section: 'self' })
  );
  expect(result.current.ratio).toBe(0.6);
});
