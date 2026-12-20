import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useWorkspaceTabs, type SessionTab } from './useWorkspaceTabs';
import { projectFileTabKey } from '@keeco/shared/pluginUI/fileNavigation';
// Terminal descriptors validate against the registered provider policy.
import './terminal/terminalResource';
import {
  browserContainerKey,
  editorContainerKey,
  readWorkspaceLayout,
  terminalContainerKey,
  workspaceLayoutKey,
  writeWorkspaceLayout,
  type BrowserSubTab,
  type TerminalSubTab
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
const editorPlaceholder: SessionTab = {
  key: editorContainerKey,
  kind: 'editor-container',
  title: '文件'
};
const browserPlaceholder: SessionTab = {
  key: browserContainerKey,
  kind: 'browser-container',
  title: '浏览器'
};
const terminalPlaceholder: SessionTab = {
  key: terminalContainerKey,
  kind: 'terminal-container',
  title: '终端'
};
// The terminal provider validates resource ids as UUIDv7.
const terminalId = (n: number) => `0199a8ee-1111-7000-8000-${String(n).padStart(12, '0')}`;
const terminalTab = (id: string): TerminalSubTab => ({
  key: `resource:terminal:${id}`,
  kind: 'resource',
  provider: 'terminal',
  resourceId: id,
  version: 1,
  title: 'zsh'
});
const browserPage = (id: string): SessionTab => ({
  key: `interaction:${id}`,
  kind: 'interaction-resource',
  title: '新闻',
  resourceId: id,
  resourceKind: 'browser'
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
    first.result.current.moveProjectFiles('p', 'main.ts', 'new.ts');
  });
  first.unmount();
  const second = renderHook(() => useWorkspaceTabs('recorded-file', true));
  expect(second.result.current.tabs).toEqual([
    { ...code, path: 'new.ts', key: 'project-file:p:new.ts', title: 'new.ts' },
    recorded
  ]);
  expect(second.result.current.active).toBe(recorded.key);
});
it('migrates the retired interaction overview into the browser container behind one launch page', () => {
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
        { key: 'browser', kind: 'browser', title: '浏览器' },
        { key: 'browser:2', kind: 'browser', title: '浏览器' },
        live
      ],
      active: 'interaction',
      lastActive: 'interaction',
      full: false
    })
  );
  const restored = readWorkspaceLayout('retired-overview');
  expect(restored?.tabs).toEqual([browserPlaceholder]);
  expect(restored?.containers?.browser?.subTabs).toEqual([
    { key: 'browser', kind: 'browser', title: '浏览器' },
    live
  ]);
  expect(restored?.containers?.browser?.activeSub).toBe('browser');
  expect(restored?.active).toBe(browserContainerKey);
  expect(restored?.lastActive).toBeUndefined();
});
it('migrates files, terminals and browsers into their containers at the first adopted position', () => {
  localStorage.setItem(
    workspaceLayoutKey('mixed-v1'),
    JSON.stringify({
      version: 1,
      tabs: [
        doc,
        { key: 'project-files:p', kind: 'project-files', title: '文件', projectId: 'p' },
        code,
        browserPage('page'),
        terminalTab(terminalId(1)),
        { key: 'browser:3', kind: 'browser', title: '浏览器' }
      ],
      active: 'project-file:p:main.ts',
      full: true,
      ratio: 0.5
    })
  );
  const restored = readWorkspaceLayout('mixed-v1');
  // The tree tab is retired; placeholders sit where the first adopted tab used to be.
  expect(restored?.tabs).toEqual([doc, editorPlaceholder, browserPlaceholder, terminalPlaceholder]);
  expect(restored?.containers?.editor?.subTabs).toEqual([code]);
  // Terminals now migrate to their own top-level container, not the editor dock.
  expect(restored?.containers?.editor?.terminalPanel).toMatchObject({
    open: false,
    subTabs: [],
    activeSub: null
  });
  expect(restored?.containers?.terminal).toEqual({
    subTabs: [terminalTab(terminalId(1))],
    activeSub: null
  });
  expect(restored?.containers?.browser?.subTabs).toEqual([
    browserPage('page'),
    { key: 'browser', kind: 'browser', title: '浏览器' }
  ]);
  // Active file lands on the editor container selection.
  expect(restored?.active).toBe(editorContainerKey);
  expect(restored?.containers?.editor?.activeSub).toBe(code.key);
  expect(restored?.full).toBe(true);
  expect(restored?.ratio).toBe(0.5);
  // The migration result is validated and persisted, so the next read sees v2.
  expect(JSON.parse(localStorage.getItem(workspaceLayoutKey('mixed-v1'))!).version).toBe(2);
});
it('folds stored files pages into the files container and remaps the selection across reloads', () => {
  const filesPage = {
    key: 'project-files:p',
    kind: 'project-files',
    title: '文件',
    projectId: 'p'
  };
  localStorage.setItem(
    workspaceLayoutKey('files-page-fold'),
    JSON.stringify({
      version: 2,
      tabs: [doc, filesPage, editorPlaceholder],
      active: 'project-files:p',
      lastActive: 'project-files:p',
      containers: {
        editor: {
          subTabs: [code],
          activeSub: code.key,
          tree: {},
          terminalPanel: { open: false, subTabs: [], activeSub: null }
        }
      },
      full: false,
      dismissed: ['project-files:p'],
      closed: [{ tab: { ...filesPage, projectId: 'q' }, index: 0, order: [doc.key] }]
    })
  );
  const restored = readWorkspaceLayout('files-page-fold');
  expect(restored?.tabs).toEqual([doc, editorPlaceholder]);
  expect(restored?.containers?.editor?.subTabs).toEqual([code]);
  expect(restored?.active).toBe(editorContainerKey);
  expect(restored?.lastActive).toBe(code.key);
  expect(restored?.dismissed).toEqual([]);
  expect(restored?.closed).toEqual([]);
  // The unified layout round-trips: writing the read result reads back identical.
  writeWorkspaceLayout('files-page-fold', restored!);
  expect(readWorkspaceLayout('files-page-fold')).toEqual(restored);
  expect(JSON.parse(localStorage.getItem(workspaceLayoutKey('files-page-fold'))!)).toMatchObject({
    tabs: [doc, editorPlaceholder]
  });
});
it('materializes the files container for a files page stored without one, and restores a lost placeholder', () => {
  localStorage.setItem(
    workspaceLayoutKey('files-page-only'),
    JSON.stringify({
      version: 2,
      tabs: [{ key: 'project-files:p', kind: 'project-files', title: '文件', projectId: 'p' }],
      active: 'project-files:p',
      full: false
    })
  );
  const folded = readWorkspaceLayout('files-page-only');
  expect(folded?.tabs).toEqual([editorPlaceholder]);
  expect(folded?.containers?.editor).toEqual({
    subTabs: [],
    activeSub: null,
    tree: {},
    terminalPanel: { open: false, subTabs: [], activeSub: null }
  });
  expect(folded?.active).toBe(editorContainerKey);
  writeWorkspaceLayout('files-page-only', folded!);
  expect(readWorkspaceLayout('files-page-only')).toEqual(folded);
  // A drained editor container without its placeholder regains it at read time.
  localStorage.setItem(
    workspaceLayoutKey('drained'),
    JSON.stringify({
      version: 2,
      tabs: [doc],
      active: doc.key,
      full: false,
      containers: {
        editor: {
          subTabs: [],
          activeSub: null,
          tree: {},
          terminalPanel: { open: false, subTabs: [], activeSub: null }
        }
      }
    })
  );
  const restored = readWorkspaceLayout('drained');
  expect(restored?.tabs).toEqual([doc, editorPlaceholder]);
  expect(restored?.containers?.editor?.subTabs).toEqual([]);
});
it('maps the v1 active selection onto files, browsers and the terminal container respectively', () => {
  localStorage.setItem(
    workspaceLayoutKey('active-terminal'),
    JSON.stringify({
      version: 1,
      tabs: [terminalTab(terminalId(1)), terminalTab(terminalId(2))],
      active: `resource:terminal:${terminalId(2)}`,
      full: false
    })
  );
  const terminalActive = readWorkspaceLayout('active-terminal');
  expect(terminalActive?.tabs).toEqual([terminalPlaceholder]);
  expect(terminalActive?.active).toBe(terminalContainerKey);
  expect(terminalActive?.containers?.editor).toBeUndefined();
  expect(terminalActive?.containers?.terminal).toEqual({
    activeSub: `resource:terminal:${terminalId(2)}`,
    subTabs: [terminalTab(terminalId(1)), terminalTab(terminalId(2))]
  });
  localStorage.setItem(
    workspaceLayoutKey('active-browser'),
    JSON.stringify({
      version: 1,
      tabs: [browserPage('a'), browserPage('b')],
      active: 'interaction:b',
      full: false
    })
  );
  const browserActive = readWorkspaceLayout('active-browser');
  expect(browserActive?.active).toBe(browserContainerKey);
  expect(browserActive?.containers?.browser?.activeSub).toBe('interaction:b');
  localStorage.setItem(
    workspaceLayoutKey('active-top'),
    JSON.stringify({
      version: 1,
      tabs: [doc, code],
      active: 'document:one',
      full: false
    })
  );
  const topActive = readWorkspaceLayout('active-top');
  expect(topActive?.active).toBe(doc.key);
  expect(topActive?.containers?.editor?.activeSub).toBeNull();
});
it('drops container creation entirely when a v1 layout holds no adoptable tabs', () => {
  localStorage.setItem(
    workspaceLayoutKey('no-containers'),
    JSON.stringify({ version: 1, tabs: [doc], active: 'document:one', full: false })
  );
  const restored = readWorkspaceLayout('no-containers');
  expect(restored?.tabs).toEqual([doc]);
  expect(restored?.containers).toBeUndefined();
});
it('falls back through the corruption chain: broken v2, then v1 migration, then an empty layout', () => {
  // A v2 blob that smuggles nested tabs into the top-level list is rejected.
  localStorage.setItem(
    workspaceLayoutKey('smuggled'),
    JSON.stringify({ version: 2, tabs: [code], active: code.key, full: false })
  );
  expect(readWorkspaceLayout('smuggled')).toBeUndefined();
  // Unparsable data ends the chain with an empty layout.
  localStorage.setItem(workspaceLayoutKey('broken'), '{');
  expect(readWorkspaceLayout('broken')).toBeUndefined();
  // A still-valid v1 blob behind a broken v2 write is migrated instead of lost.
  localStorage.setItem(
    workspaceLayoutKey('legacy-behind'),
    JSON.stringify({ version: 1, tabs: [doc], active: 'document:one', full: false })
  );
  expect(readWorkspaceLayout('legacy-behind')?.tabs).toEqual([doc]);
});
it('round-trips a strict v2 layout with containers, placeholders and closed entries', () => {
  const layout = {
    version: 2 as const,
    tabs: [doc, editorPlaceholder, browserPlaceholder, terminalPlaceholder],
    active: editorContainerKey,
    containers: {
      editor: {
        subTabs: [code],
        activeSub: code.key,
        tree: { width: 320, collapsed: false },
        // Docked terminals migrate to their container on write, so a strict v2
        // layout round-trips only with an empty legacy panel.
        terminalPanel: {
          open: true,
          height: 240,
          subTabs: [],
          activeSub: null
        }
      },
      browser: {
        subTabs: [{ key: 'browser', kind: 'browser', title: '浏览器' } as BrowserSubTab],
        activeSub: 'browser'
      },
      terminal: {
        subTabs: [terminalTab(terminalId(2)), terminalTab(terminalId(3))],
        activeSub: `resource:terminal:${terminalId(3)}`
      }
    },
    full: true,
    ratio: 0.4,
    dismissed: ['interaction:gone'],
    closed: [
      {
        tab: browserPage('closed'),
        index: 1,
        order: ['interaction:closed', doc.key],
        container: 'browser' as const
      },
      {
        tab: terminalTab(terminalId(4)),
        index: 2,
        order: [doc.key, `resource:terminal:${terminalId(4)}`],
        container: 'terminal' as const
      }
    ]
  };
  writeWorkspaceLayout('round-trip', layout);
  expect(readWorkspaceLayout('round-trip')).toEqual(layout);
});
it('validates placeholders, sub descriptors, caps and attribution on read', () => {
  localStorage.setItem(
    workspaceLayoutKey('validated'),
    JSON.stringify({
      version: 2,
      tabs: [
        editorPlaceholder,
        { key: 'editor-container', kind: 'editor-container', title: '重复占位' },
        { key: 'browser-container', kind: 'browser-container', title: '浏览器' },
        { key: 'terminal-container', kind: 'terminal-container', title: '终端' },
        // A placeholder key that does not match its kind is not a placeholder.
        { key: 'fake', kind: 'editor-container', title: '伪造' }
      ],
      containers: {
        editor: {
          subTabs: [
            code,
            // A revision digest that fails validation drops the whole sub descriptor.
            {
              key: 'bad',
              kind: 'project-file',
              title: 'bad',
              projectId: 'p',
              path: 'bad.ts',
              revision: { version: 1, digest: 'zz' }
            }
          ],
          activeSub: null,
          tree: { width: -5, collapsed: 'yes' },
          terminalPanel: {
            open: true,
            subTabs: [
              terminalTab(terminalId(1)),
              // Only terminal resources may join the panel list.
              {
                key: 'x',
                kind: 'resource',
                provider: 'preview',
                resourceId: 'x',
                version: 1,
                title: 'x'
              }
            ],
            activeSub: `resource:terminal:${terminalId(1)}`
          }
        },
        browser: {
          subTabs: [
            browserPage('a'),
            // Computer-use pages stay top-level, never inside the browser container.
            {
              key: 'interaction:desk',
              kind: 'interaction-resource',
              title: '桌面',
              resourceId: 'desk',
              resourceKind: 'computer'
            }
          ],
          activeSub: 'interaction:missing'
        },
        terminal: {
          subTabs: [
            terminalTab(terminalId(2)),
            terminalTab(terminalId(2)),
            // Non-terminal resources never join the terminal container.
            {
              key: 'x',
              kind: 'resource',
              provider: 'preview',
              resourceId: 'x',
              version: 1,
              title: 'x'
            }
          ],
          activeSub: `resource:terminal:${terminalId(2)}`
        }
      },
      full: false
    })
  );
  const restored = readWorkspaceLayout('validated');
  expect(restored?.tabs).toEqual([editorPlaceholder, browserPlaceholder, terminalPlaceholder]);
  expect(restored?.containers?.editor?.subTabs).toEqual([code]);
  expect(restored?.containers?.editor?.tree).toEqual({});
  expect(restored?.containers?.editor?.terminalPanel?.subTabs).toEqual([
    terminalTab(terminalId(1))
  ]);
  expect(restored?.containers?.editor?.terminalPanel?.activeSub).toBe(
    `resource:terminal:${terminalId(1)}`
  );
  expect(restored?.containers?.browser?.subTabs).toEqual([browserPage('a')]);
  // A stale container selection is cleared, never resurrected.
  expect(restored?.containers?.browser?.activeSub).toBeNull();
  expect(restored?.containers?.terminal).toEqual({
    subTabs: [terminalTab(terminalId(2))],
    activeSub: `resource:terminal:${terminalId(2)}`
  });
});
it('caps every container sub list at one hundred nested tabs', () => {
  const files = Array.from({ length: 120 }, (_, i) => ({
    key: `project-file:p:${i}`,
    kind: 'project-file',
    title: String(i),
    projectId: 'p',
    path: String(i)
  }));
  const pages = Array.from({ length: 105 }, (_, i) => browserPage(`p${i}`));
  const terminals = Array.from({ length: 105 }, (_, i) => terminalTab(terminalId(i + 1)));
  localStorage.setItem(
    workspaceLayoutKey('capped'),
    JSON.stringify({
      version: 2,
      tabs: [editorPlaceholder, browserPlaceholder, terminalPlaceholder],
      active: null,
      containers: {
        editor: {
          subTabs: files,
          activeSub: null,
          tree: {},
          terminalPanel: { open: false, subTabs: [], activeSub: null }
        },
        browser: { subTabs: pages, activeSub: null },
        terminal: { subTabs: terminals, activeSub: null }
      },
      full: false
    })
  );
  const restored = readWorkspaceLayout('capped');
  expect(restored?.containers?.editor?.subTabs).toHaveLength(100);
  expect(restored?.containers?.browser?.subTabs).toHaveLength(100);
  expect(restored?.containers?.terminal?.subTabs).toHaveLength(100);
});
it('drops closed entries whose container attribution contradicts their kind', () => {
  localStorage.setItem(
    workspaceLayoutKey('closed-check'),
    JSON.stringify({
      version: 2,
      tabs: [doc],
      active: doc.key,
      full: false,
      closed: [
        {
          tab: browserPage('ok'),
          index: 0,
          order: ['interaction:ok'],
          container: 'browser'
        },
        { tab: browserPage('bad'), index: 0, order: ['interaction:bad'], container: 'editor' },
        {
          tab: terminalTab(terminalId(5)),
          index: 0,
          order: [`resource:terminal:${terminalId(5)}`],
          container: 'terminal'
        },
        // Terminals no longer belong to the editor dock.
        {
          tab: terminalTab(terminalId(6)),
          index: 0,
          order: [`resource:terminal:${terminalId(6)}`],
          container: 'editor',
          panel: 'terminal'
        },
        { tab: doc, index: 0, order: [doc.key] }
      ]
    })
  );
  const restored = readWorkspaceLayout('closed-check');
  expect(restored?.closed).toEqual([
    { tab: browserPage('ok'), index: 0, order: ['interaction:ok'], container: 'browser' },
    {
      tab: terminalTab(terminalId(5)),
      index: 0,
      order: [`resource:terminal:${terminalId(5)}`],
      container: 'terminal'
    },
    { tab: doc, index: 0, order: [doc.key] }
  ]);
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
    version: 2,
    tabs: [doc],
    active: doc.key,
    full: false,
    ratio: undefined,
    dismissed: [],
    closed: []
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
  expect(restored.tabs).toEqual([
    { key: 'start:1', kind: 'start', title: '新标签页' },
    doc,
    editorPlaceholder
  ]);
  expect(restored.containers?.editor?.subTabs).toEqual([code]);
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

it('restores reference identity inside the editor container while leaving authorization to the server', () => {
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
  const restored = readWorkspaceLayout('account:project:p')!;
  expect(restored.containers?.editor?.subTabs).toEqual([reference]);
  expect(restored.containers?.editor?.activeSub).toBe(reference.key);
  expect(restored.tabs).toEqual([editorPlaceholder]);
  expect(restored.active).toBe(editorContainerKey);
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
  // The kept files main tab persists with the visit: closing its file in the
  // first visit never closed the main tab, so the restore keeps the placeholder.
  expect(second.result.current.tabs.map((tab) => tab.key)).toEqual([doc.key, 'editor-container']);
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

it('restores the materials main tab with its section so the strip order survives reloads', () => {
  localStorage.setItem(
    workspaceLayoutKey('materials-order'),
    JSON.stringify({
      version: 1,
      active: 'materials',
      full: false,
      tabs: [
        { key: 'changes', kind: 'changes', title: '产物与变更' },
        { key: 'materials', kind: 'materials', title: '资料', section: 'knowledge' }
      ]
    })
  );
  expect(readWorkspaceLayout('materials-order')).toMatchObject({
    active: 'materials',
    tabs: [
      { key: 'changes', kind: 'changes' },
      { key: 'materials', kind: 'materials', section: 'knowledge' }
    ]
  });
  // An unknown section is dropped from the tab but keeps the tab mounted.
  localStorage.setItem(
    workspaceLayoutKey('materials-bad-section'),
    JSON.stringify({
      version: 1,
      active: 'materials',
      full: false,
      tabs: [{ key: 'materials', kind: 'materials', title: '资料', section: 'nope' }]
    })
  );
  expect(readWorkspaceLayout('materials-bad-section')?.tabs).toEqual([
    { key: 'materials', kind: 'materials', title: '资料' }
  ]);
});
