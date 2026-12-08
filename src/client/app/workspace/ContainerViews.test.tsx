import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  BrowserContainerView,
  EditorContainerView
} from './ContainerViews';
import type {
  BrowserContainerLayout,
  EditorContainerLayout
} from './workspaceTabStorage';
import type { SessionTab } from './useWorkspaceTabs';
import './terminal/terminalResource';
afterEach(() => localStorage.clear());
const file = (key: string, path: string): SessionTab => ({
  key,
  kind: 'project-file',
  title: path,
  projectId: 'p',
  path
});
const terminal = (id: string): SessionTab => ({
  key: `resource:terminal:${id}`,
  kind: 'resource',
  provider: 'terminal',
  resourceId: id,
  version: 1,
  title: 'zsh'
});
const editorContainer = (
  overrides?: Partial<EditorContainerLayout>
): EditorContainerLayout => ({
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
    />
  );
it('renders the editor sub strip with selection, close and dock layout controls', () => {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  const setTree = vi.fn();
  const setTerminalPanel = vi.fn();
  renderEditor(editorContainer(), { onSelect, onClose, setTree, setTerminalPanel });
  const tabs = within(screen.getByRole('tablist', { name: '编辑器标签页' })).getAllByRole('tab');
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
it('hides the file tree without file tabs or when collapsed, and shows the expand control', () => {
  const view = renderEditor(editorContainer({ subTabs: [] }));
  expect(screen.queryByRole('button', { name: '隐藏文件树' })).toBeNull();
  view.unmount();
  renderEditor(editorContainer({ tree: { collapsed: true } }));
  expect(screen.queryByRole('tablist', { name: '编辑器标签页' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '显示文件树' })).toBeTruthy();
});
it('drives the terminal panel visibility from the stored open state and sub pages', () => {
  const view = renderEditor(
    editorContainer({ terminalPanel: { open: false, subTabs: [terminal('t1')], activeSub: null } })
  );
  expect(screen.queryByRole('tablist', { name: '终端标签页' })).toBeNull();
  expect(screen.getByRole('button', { name: '展开终端面板' })).toBeTruthy();
  view.unmount();
  renderEditor(
    editorContainer({ terminalPanel: { open: true, subTabs: [], activeSub: null } })
  );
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
