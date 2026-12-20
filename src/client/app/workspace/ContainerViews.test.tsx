import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BrowserContainerView, EditorContainerView, TerminalContainerView } from './ContainerViews';
import type { SessionTab } from './useWorkspaceTabs';
import type {
  BrowserContainerLayout,
  EditorContainerLayout,
  EditorSubTab,
  TerminalContainerLayout,
  TerminalSubTab
} from './workspaceTabStorage';
import './terminal/terminalResource';
vi.mock('./WorkspaceResourceContributions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./WorkspaceResourceContributions')>();
  return {
    ...actual,
    WorkspaceResourceLaunchers: ({ onOpen }: { onOpen: (tab: SessionTab) => boolean }) => (
      <button
        type="button"
        onClick={() =>
          onOpen({
            key: 'resource:terminal:new',
            kind: 'resource',
            provider: 'terminal',
            resourceId: 'new',
            version: 1,
            title: 'zsh'
          })
        }
      >
        新建终端
      </button>
    )
  };
});
afterEach(() => localStorage.clear());
const file = (key: string, path: string): EditorSubTab => ({
  key,
  kind: 'project-file',
  title: path,
  projectId: 'p',
  path
});
const terminal = (id: string): TerminalSubTab => ({
  key: `resource:terminal:${id}`,
  kind: 'resource',
  provider: 'terminal',
  resourceId: id,
  version: 1,
  title: 'zsh'
});
const editorContainer = (overrides?: Partial<EditorContainerLayout>): EditorContainerLayout => ({
  subTabs: [file('a', 'main.ts'), file('b', 'util.ts')],
  activeSub: 'a',
  tree: {},
  terminalPanel: {
    open: true,
    subTabs: [terminal('t1'), terminal('t2')],
    activeSub: 'resource:terminal:t1'
  },
  ...overrides
});
const browserContainer = (overrides?: Partial<BrowserContainerLayout>): BrowserContainerLayout => ({
  subTabs: [
    { key: 'browser', kind: 'browser', title: '浏览器' },
    {
      key: 'interaction:web',
      kind: 'interaction-resource',
      title: '新闻',
      resourceId: 'web',
      resourceKind: 'browser'
    }
  ],
  activeSub: 'interaction:web',
  ...overrides
});
const renderEditor = (
  container: EditorContainerLayout,
  handlers: {
    onSelect?: (key: string) => void;
    onClose?: (key: string) => void;
    setTree?: (patch: { width?: number; collapsed?: boolean }) => void;
    setTerminalPanel?: (patch: { open?: boolean; height?: number }) => void;
    onNewFile?: () => void;
  } = {}
) =>
  render(
    <EditorContainerView
      container={container}
      projectId="p"
      renderTab={() => <p>内容</p>}
      scopeToken={{}}
      onSelectSub={handlers.onSelect ?? (() => {})}
      onCloseSub={handlers.onClose ?? (() => {})}
      onReorderSub={() => {}}
      setTree={handlers.setTree ?? (() => {})}
      setTerminalPanel={handlers.setTerminalPanel ?? (() => {})}
      onNewFile={handlers.onNewFile}
    />
  );
it('renders the editor sub strip with selection, close and dock layout controls', () => {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  const setTree = vi.fn();
  const setTerminalPanel = vi.fn();
  renderEditor(editorContainer(), { onSelect, onClose, setTree, setTerminalPanel });
  const tabs = within(screen.getByRole('tablist', { name: '文件标签页' })).getAllByRole('tab');
  expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual(['main.ts', 'util.ts']);
  expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('tab', { name: 'util.ts' }));
  expect(onSelect).toHaveBeenCalledWith('b');
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：main.ts' }));
  expect(onClose).toHaveBeenCalledWith('a');
  // The tree dock sits on the right with its hide toggle and create actions.
  expect(screen.getByRole('button', { name: '隐藏文件树' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建文件' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建文件夹' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '隐藏文件树' }));
  expect(setTree).toHaveBeenCalledWith({ collapsed: true });
  // The terminal panel renders its own strip and a collapse control.
  expect(screen.getByRole('tablist', { name: '终端标签页' })).toBeTruthy();
  expect(screen.getAllByRole('tab', { name: 'zsh' })).toHaveLength(2);
  fireEvent.click(screen.getAllByRole('button', { name: '收起终端面板' })[0]!);
  expect(setTerminalPanel).toHaveBeenCalledWith({ open: false });
});
it('keeps the file tree docked with an empty editor area, and collapses it on demand', () => {
  const view = renderEditor(editorContainer({ subTabs: [] }));
  expect(screen.getByRole('button', { name: '隐藏文件树' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '新建文件' })).toBeTruthy();
  // The kept empty surface shows the open-from-directory guide; the strip's
  // own 打开文件 action above it stays the single open entry.
  expect(screen.getByText('没有打开的文件')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '打开文件' })).toBeNull();
  view.unmount();
  const onNewFile = vi.fn();
  const guided = renderEditor(editorContainer({ subTabs: [] }), { onNewFile });
  expect(screen.getByText('没有打开的文件')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '打开文件' }));
  expect(onNewFile).toHaveBeenCalledTimes(1);
  guided.unmount();
  renderEditor(editorContainer({ tree: { collapsed: true } }));
  expect(screen.queryByRole('tablist', { name: '文件标签页' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '显示文件树' })).toBeTruthy();
});
it('opens the document chooser from the plus control on the file strip', () => {
  const onNewFile = vi.fn();
  render(
    <EditorContainerView
      container={editorContainer()}
      projectId="p"
      renderTab={() => <p>内容</p>}
      scopeToken={{}}
      onSelectSub={() => {}}
      onCloseSub={() => {}}
      onReorderSub={() => {}}
      setTree={() => {}}
      setTerminalPanel={() => {}}
      onNewFile={onNewFile}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '打开文件' }));
  expect(onNewFile).toHaveBeenCalledTimes(1);
});
it('drives the terminal panel visibility from the stored open state and sub pages', () => {
  const view = renderEditor(
    editorContainer({ terminalPanel: { open: false, subTabs: [terminal('t1')], activeSub: null } })
  );
  expect(screen.queryByRole('tablist', { name: '终端标签页' })).toBeNull();
  expect(screen.getByRole('button', { name: '展开终端面板' })).toBeTruthy();
  view.unmount();
  renderEditor(editorContainer({ terminalPanel: { open: true, subTabs: [], activeSub: null } }));
  expect(screen.queryByRole('tablist', { name: '终端标签页' })).toBeNull();
});
it('renders the browser sub strip with selection and forwards nested pages', () => {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <BrowserContainerView
      container={browserContainer()}
      renderTab={(tab) => <p>{tab.key}</p>}
      compact={false}
      onSelectSub={onSelect}
      onCloseSub={onClose}
      onReorderSub={() => {}}
      onNewBrowserTab={() => {}}
    />
  );
  const tabs = screen.getAllByRole('tab');
  expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual(['浏览器', '新闻']);
  expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('tab', { name: '浏览器' }));
  expect(onSelect).toHaveBeenCalledWith('browser');
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：新闻' }));
  expect(onClose).toHaveBeenCalledWith('interaction:web');
  expect(screen.getByText('interaction:web')).toBeTruthy();
});
it('adds a browser window from the plus control on the sub strip', () => {
  const onNewBrowserTab = vi.fn();
  render(
    <BrowserContainerView
      container={browserContainer()}
      renderTab={(tab) => <p>{tab.key}</p>}
      compact={false}
      onSelectSub={() => {}}
      onCloseSub={() => {}}
      onReorderSub={() => {}}
      onNewBrowserTab={onNewBrowserTab}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '新建浏览器标签页' }));
  expect(onNewBrowserTab).toHaveBeenCalledTimes(1);
});
const terminalContainer = (
  overrides?: Partial<TerminalContainerLayout>
): TerminalContainerLayout => ({
  subTabs: [terminal('t1'), terminal('t2')],
  activeSub: 'resource:terminal:t2',
  ...overrides
});
it('renders the terminal sub strip with selection and close', () => {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(
    <TerminalContainerView
      container={terminalContainer()}
      renderTab={(tab) => <p>{tab.key}</p>}
      onSelectSub={onSelect}
      onCloseSub={onClose}
      onReorderSub={() => {}}
      onOpenResource={() => true}
    />
  );
  const tabs = within(screen.getByRole('tablist', { name: '终端标签页' })).getAllByRole('tab');
  expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual(['zsh', 'zsh']);
  expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
  fireEvent.click(tabs[0]!);
  expect(onSelect).toHaveBeenCalledWith('resource:terminal:t1');
  fireEvent.click(screen.getAllByRole('button', { name: '关闭标签页：zsh' })[0]!);
  expect(onClose).toHaveBeenCalledWith('resource:terminal:t1');
  expect(screen.getByText('resource:terminal:t2')).toBeTruthy();
});
it('opens the terminal launcher from the plus control and forwards the created resource', async () => {
  const onOpenResource = vi.fn(() => true);
  render(
    <TerminalContainerView
      container={terminalContainer({ subTabs: [], activeSub: null })}
      renderTab={(tab) => <p>{tab.key}</p>}
      onSelectSub={() => {}}
      onCloseSub={() => {}}
      onReorderSub={() => {}}
      onOpenResource={onOpenResource}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '新建终端标签页' }));
  fireEvent.click(await screen.findByRole('button', { name: '新建终端' }));
  expect(onOpenResource).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'resource', provider: 'terminal' })
  );
});
it('uses the measured default dock width when no width is persisted', () => {
  renderEditor(editorContainer());
  expect(document.querySelector('.workspace-container-tree-dock')!.getAttribute('style')).toBe('width: 240px;');
});
