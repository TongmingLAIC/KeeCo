import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useWorkspaceTabs, type SessionTab } from './useWorkspaceTabs';
import { workspaceTabProvider } from './workspaceTabRegistry';
import { fileEntryKey, projectFileTabKey } from '@keeco/shared/pluginUI/fileNavigation';
import {
  readWorkspaceLayout,
  workspaceLayoutKey,
  writeWorkspaceLayout
} from './workspaceTabStorage';
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});
const doc: SessionTab = {
  key: 'document:one',
  kind: 'document',
  title: 'report.docx',
  file: { name: 'report.docx', documentId: 'one' }
};
const code: SessionTab = {
  key: 'project-file:p:main.ts',
  kind: 'project-file',
  title: 'main.ts',
  projectId: 'p',
  path: 'main.ts'
};
it('keeps other tabs when a provider cannot decode a saved descriptor', () => {
  localStorage.setItem(
    workspaceLayoutKey('partial'),
    JSON.stringify({
      version: 1,
      tabs: [code, doc],
      active: code.key
    })
  );
  vi.spyOn(workspaceTabProvider(code.kind)!, 'descriptor').mockImplementationOnce(() => {
    throw new Error('Unsupported descriptor');
  });
  expect(readWorkspaceLayout('partial')).toMatchObject({ tabs: [doc], active: doc.key });
});
it('restores the editable original independently from a publication with the same ID', () => {
  const entry = {
    kind: 'attachment' as const,
    id: 'notes',
    name: 'notes.txt',
    mediaType: 'text/plain',
    version: null
  };
  const local = {
    ...entry,
    localFile: true as const,
    preview: 'private draft',
    localDigest: 'private revision'
  };
  const publication = { key: fileEntryKey(entry), kind: 'file' as const, title: entry.name, entry };
  writeWorkspaceLayout('original', {
    tabs: [doc, { ...publication, entry: local }],
    active: publication.key,
    lastActive: publication.key,
    full: false
  });
  const restored = renderHook(() => useWorkspaceTabs('original', true));
  expect(restored.result.current.active).toBe(fileEntryKey(local));
  act(() => restored.result.current.open(publication));
  expect(restored.result.current.tabs.map((tab) => tab.key)).toEqual([
    doc.key,
    fileEntryKey(local),
    publication.key
  ]);
  expect(localStorage.getItem(workspaceLayoutKey('original'))).not.toContain('private');
});
it('keeps a saved file revision distinct from the live editor across moves and reloads', () => {
  const revision = { version: 3, digest: 'a'.repeat(64) };
  const recorded: SessionTab = {
    ...code,
    key: projectFileTabKey(code.projectId, code.path, revision),
    revision
  };
  const first = renderHook(() => useWorkspaceTabs('recorded-file', true));
  act(() => {
    first.result.current.open(code);
    first.result.current.open(recorded);
    first.result.current.relocateTabs('project-file', 'p', 'main.ts', 'new.ts');
  });
  first.unmount();
  const second = renderHook(() => useWorkspaceTabs('recorded-file', true));
  expect(second.result.current.tabs).toEqual([
    { ...code, path: 'new.ts', key: 'project-file:p:new.ts', title: 'new.ts' },
    recorded
  ]);
  expect(second.result.current.active).toBe(recorded.key);
});
it('drops the retired interaction overview while preserving browser and live resource tabs', () => {
  const browser = { key: 'browser', kind: 'browser', title: '浏览器' };
  const live = {
    key: 'interaction:page',
    kind: 'interaction-resource',
    title: '浏览器',
    resourceId: 'page',
    resourceKind: 'browser'
  };
  localStorage.setItem(
    workspaceLayoutKey('retired-overview'),
    JSON.stringify({
      version: 1,
      tabs: [
        { key: 'interaction', kind: 'interaction', title: '运行中的页面与桌面' },
        browser,
        live
      ],
      active: 'interaction',
      lastActive: 'interaction',
      full: false
    })
  );
  const restored = readWorkspaceLayout('retired-overview');
  expect(restored?.tabs).toEqual([browser, live]);
  expect(restored?.active).toBe('browser');
  expect(restored?.lastActive).toBeUndefined();
});
it('restores ordered Office and code tabs, selection, full view and split ratio across remounts', () => {
  const first = renderHook(() => useWorkspaceTabs('account:session:a', true));
  act(() => {
    first.result.current.open(doc);
    first.result.current.open(code);
    first.result.current.setRatio(0.42);
  });
  act(() => {
    first.result.current.reorder(code.key, doc.key);
    first.result.current.select(doc.key);
    first.result.current.toggleFull();
  });
  first.unmount();
  const second = renderHook(() => useWorkspaceTabs('account:session:a', true));
  expect(second.result.current.tabs).toEqual([code, doc]);
  expect(second.result.current.active).toBe(doc.key);
  expect(second.result.current.ratio).toBe(0.42);
  expect(second.result.current.full).toBe(true);
});
it('isolates accounts and sessions and restores hidden/empty workspaces without resurrecting the last Office file', () => {
  const hook = renderHook(({ scope }) => useWorkspaceTabs(scope, true), {
    initialProps: { scope: 'user:a' }
  });
  act(() => {
    hook.result.current.open(doc);
    hook.result.current.setRatio(0.4);
    hook.result.current.hide();
  });
  hook.rerender({ scope: 'user:b' });
  expect(hook.result.current.tabs).toEqual([]);
  act(() => hook.result.current.open(code));
  hook.rerender({ scope: 'user:a' });
  expect(hook.result.current.tabs).toEqual([doc]);
  expect(hook.result.current.active).toBeNull();
  expect(hook.result.current.ratio).toBe(0.4);
  act(() => hook.result.current.close(doc.key));
  hook.rerender({ scope: 'other-user:a' });
  expect(hook.result.current.tabs).toEqual([]);
  hook.rerender({ scope: 'user:a' });
  expect(hook.result.current.tabs).toEqual([]);
  expect(hook.result.current.restored).toBe(true);
});
it('reuses a restored empty chooser instead of accumulating blank tabs', () => {
  writeWorkspaceLayout('new', {
    tabs: [{ key: 'start:1', kind: 'start', title: '新标签页' }],
    active: 'start:1',
    full: false
  });
  const { result } = renderHook(() => useWorkspaceTabs('new', true));
  act(() => result.current.newTab());
  expect(result.current.tabs.map((t) => t.key)).toEqual(['start:1']);
});
it('validates corrupt caches, deduplicates keys, and never persists previews or unknown properties', () => {
  localStorage.setItem(workspaceLayoutKey('broken'), '{');
  expect(readWorkspaceLayout('broken')).toBeUndefined();
  localStorage.setItem(
    workspaceLayoutKey('broken'),
    JSON.stringify({
      version: 1,
      tabs: [null, doc, doc, { key: 'x', kind: 'unknown', title: 'x' }],
      active: 'missing',
      ratio: 2
    })
  );
  expect(readWorkspaceLayout('broken')).toEqual({
    tabs: [doc],
    active: doc.key,
    full: false,
    ratio: undefined,
    dismissed: []
  });
  const entry = {
    id: 'a',
    kind: 'attachment' as const,
    name: 'a.html',
    mediaType: 'text/html',
    sizeBytes: 2,
    version: null,
    updatedAt: '',
    preview: 'private body'
  };
  writeWorkspaceLayout('safe', {
    tabs: [{ key: 'attachment:a', kind: 'file', title: 'a.html', entry }],
    active: null,
    full: false
  });
  expect(localStorage.getItem(workspaceLayoutKey('safe'))).not.toContain('private body');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota');
  });
  expect(() =>
    writeWorkspaceLayout('safe', { tabs: [doc], active: doc.key, full: false })
  ).not.toThrow();
});

it('preserves the guide alongside documents while dropping unrecognized pages', () => {
  localStorage.setItem(
    workspaceLayoutKey('files'),
    JSON.stringify({
      version: 1,
      active: 'artifacts',
      tabs: [
        { key: 'start:1', kind: 'start', title: '新标签页' },
        {
          key: 'artifacts',
          title: '文件',
          kind: 'artifacts',
          view: { source: 'personal', entries: ['private'] }
        },
        doc,
        code
      ]
    })
  );
  const restored = readWorkspaceLayout('files')!;
  expect(restored.tabs).toEqual([{ key: 'start:1', kind: 'start', title: '新标签页' }, doc, code]);
  expect(restored.active).toBe('start:1');
  writeWorkspaceLayout('files', restored);
  expect(localStorage.getItem(workspaceLayoutKey('files'))).not.toMatch(/artifacts|private/);
});

it('restores the last viewed tab after hiding and remounting, never a retired or unrecognized target', () => {
  const first = renderHook(() => useWorkspaceTabs('resume', true));
  act(() => {
    first.result.current.open(doc);
    first.result.current.open(code);
    first.result.current.select(doc.key);
    first.result.current.hide();
  });
  first.unmount();
  const second = renderHook(() => useWorkspaceTabs('resume', true));
  expect(second.result.current.active).toBeNull();
  expect(second.result.current.resumeKey).toBe(doc.key);
  act(() => second.result.current.close(doc.key));
  expect(second.result.current.resumeKey).toBe(code.key);
  expect(second.result.current.active).toBeNull();
});

it('retains an inactive guide in place when reloading the selected content page', () => {
  const first = renderHook(() => useWorkspaceTabs('inactive-guide', true));
  act(() => first.result.current.newTab());
  const guide = first.result.current.tabs[0]!;
  act(() => first.result.current.open(doc));
  first.unmount();
  const restored = renderHook(() => useWorkspaceTabs('inactive-guide', true));
  expect(restored.result.current.tabs).toEqual([guide, doc]);
  expect(restored.result.current.active).toBe(doc.key);
});

it('replaces the launch chooser with a resource tab, persists only its descriptor and deduplicates reopening', () => {
  const hook = renderHook(() => useWorkspaceTabs('account:interaction', true));
  act(() => hook.result.current.openTool('browser'));
  const tab: SessionTab = {
    kind: 'interaction-resource',
    key: 'interaction:resource',
    title: '浏览器',
    resourceId: 'resource',
    resourceKind: 'browser',
    url: 'https://example.com/'
  };
  act(() =>
    hook.result.current.open(tab, {
      replaceTab: hook.result.current.captureTarget(hook.result.current.active!)
    })
  );
  expect(hook.result.current.tabs).toEqual([tab]);
  act(() => hook.result.current.open(tab));
  expect(hook.result.current.tabs).toEqual([tab]);
  hook.unmount();
  const restored = renderHook(() => useWorkspaceTabs('account:interaction', true));
  expect(restored.result.current.tabs).toEqual([tab]);
  expect(localStorage.getItem(workspaceLayoutKey('account:interaction'))).not.toMatch(
    /controllerToken|ticketRef|dataRef/
  );
});

it('keeps meeting tabs alongside documents across closing, reopening and session restoration', () => {
  const meeting: SessionTab = {
    key: 'meeting',
    kind: 'plugin',
    pluginKey: 'keeco.meeting',
    view: 'record',
    version: 1,
    title: '会议记录'
  };
  const first = renderHook(() => useWorkspaceTabs('account:session:meeting', true));
  act(() => {
    first.result.current.open(doc);
    first.result.current.open(meeting);
  });
  act(() => first.result.current.select(doc.key));
  expect(first.result.current.tabs).toEqual([doc, meeting]);
  act(() => first.result.current.close(meeting.key));
  expect(first.result.current.active).toBe(doc.key);
  act(() => first.result.current.restoreClosed(first.result.current.lastClosed!));
  expect(first.result.current.active).toBe(meeting.key);
  first.unmount();
  const restored = renderHook(() => useWorkspaceTabs('account:session:meeting', true));
  expect(restored.result.current.tabs).toEqual([doc, meeting]);
  expect(restored.result.current.active).toBe(meeting.key);
});

it('preserves an unavailable plugin tab for later recovery without persisting execution data', () => {
  const tab = {
    key: 'future',
    kind: 'plugin',
    pluginKey: 'keeco.future',
    view: 'main',
    version: 1,
    title: '资料'
  };
  localStorage.setItem(
    workspaceLayoutKey('unavailable-plugin'),
    JSON.stringify({
      version: 1,
      tabs: [doc, { ...tab, moduleUrl: 'https://invalid.example', accessToken: 'secret' }],
      active: 'future',
      full: false
    })
  );
  const restored = readWorkspaceLayout('unavailable-plugin')!;
  expect(restored.tabs).toEqual([doc, tab]);
  expect(restored.active).toBe('future');
  writeWorkspaceLayout('unavailable-plugin', restored);
  expect(localStorage.getItem(workspaceLayoutKey('unavailable-plugin'))).not.toMatch(
    /moduleUrl|accessToken|secret/
  );
});

it('restores a whiteboard resource descriptor alongside the shared document tabs', () => {
  const whiteboard: SessionTab = {
    key: 'whiteboard:0199a8ee-1111-7000-8000-000000000002',
    kind: 'whiteboard',
    boardId: '0199a8ee-1111-7000-8000-000000000002',
    title: '想法白板'
  };
  const first = renderHook(() => useWorkspaceTabs('account:session:whiteboard', true));
  act(() => {
    first.result.current.open(doc);
    first.result.current.open(whiteboard);
  });
  first.unmount();
  const restored = renderHook(() => useWorkspaceTabs('account:session:whiteboard', true));
  expect(restored.result.current.tabs).toEqual([doc, whiteboard]);
  expect(restored.result.current.active).toBe(whiteboard.key);
});

it('restores reference identity while leaving its authorization and pinned revision to the server', () => {
  const reference: SessionTab = {
    key: 'project-reference:p:r',
    kind: 'project-reference',
    projectId: 'p',
    materialId: 'r',
    title: '需求.md'
  };
  writeWorkspaceLayout('account:project:p', {
    tabs: [reference],
    active: reference.key,
    full: false
  });
  expect(readWorkspaceLayout('account:project:p')?.tabs).toEqual([reference]);
});

it('discovers resources quietly and remembers dismissed views across session visits', () => {
  const first = renderHook(() => useWorkspaceTabs('quiet-discovery', true));
  act(() => first.result.current.attach(code, 'background'));
  expect(first.result.current.active).toBeNull();
  expect(first.result.current.resumeKey).toBe(code.key);
  act(() => first.result.current.open(doc));
  act(() => first.result.current.close(code.key));
  first.unmount();
  const second = renderHook(() => useWorkspaceTabs('quiet-discovery', true));
  act(() => second.result.current.attach(code, 'background'));
  expect(second.result.current.tabs).toEqual([doc]);
  expect(second.result.current.active).toBe(doc.key);
  act(() => second.result.current.open(code));
  expect(second.result.current.active).toBe(code.key);
  second.unmount();
  const third = renderHook(() => useWorkspaceTabs('quiet-discovery', true));
  expect(third.result.current.tabs).toEqual([doc, code]);
  expect(third.result.current.active).toBe(code.key);
});

it('restores the main conversation for a retired coordinator tab and preserves member tabs', () => {
  const member = {
    key: 'session-agent:delegation:a',
    kind: 'session-agent',
    memberKey: 'delegation:a',
    title: '甲'
  };
  localStorage.setItem(
    workspaceLayoutKey('old-members'),
    JSON.stringify({
      version: 1,
      active: 'session-agent:coordinator',
      full: true,
      tabs: [
        {
          key: 'session-agent:coordinator',
          kind: 'session-agent',
          memberKey: 'coordinator',
          title: 'KeeCo'
        },
        member
      ]
    })
  );
  expect(readWorkspaceLayout('old-members')).toMatchObject({
    active: null,
    full: false,
    tabs: [member]
  });
});
