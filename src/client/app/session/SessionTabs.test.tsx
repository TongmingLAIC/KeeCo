import { sessionResourceGuide } from '../plugins/useSessionResources';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionTabs, SessionTabStart } from './SessionTabs';
import { useSessionTabs } from './useSessionTabs';
import { ContentLoadingBoundary } from '@keeco/components/basic/ContentLoadingBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { BrowserToolbar } from '@keeco/components/advanced/BrowserToolbar';
import { LoadFailure, LoadFailureScope } from '@keeco/components/basic/LoadFailure';
const viewport = vi.hoisted(() => ({ compact: false }));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => viewport.compact
}));
afterEach(() => {
  cleanup();
  viewport.compact = false;
});

it('keeps a restored conversation usable while a retained file pane is loading', () => {
  viewport.compact = true;
  render(
    <ContentLoadingBoundary>
      <input aria-label="消息输入" />
      <SessionTabs
        tabs={[
          {
            key: 'doc',
            kind: 'document',
            title: '报告.pptx',
            file: { documentId: 'doc', name: '报告.pptx' }
          }
        ]}
        active={null}
        documentTabKey="doc"
        full={false}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onHide={vi.fn()}
        renderTab={() => null}
        documentPane={<ContentState busy title="正在读取文件…" />}
      />
    </ContentLoadingBoundary>
  );
  expect(document.querySelector('.sess-tab-document[hidden] [aria-busy=true]')).toBeTruthy();
  expect(screen.getByLabelText('消息输入').closest('[inert],[aria-hidden=true]')).toBeNull();
});

it('opens mobile goals and files without offering unavailable project tools', () => {
  const onOpen = vi.fn();
  const onFile = vi.fn();
  const onProject = vi.fn();
  const view = render(
    <SessionTabStart
      hasSession
      localMobile

      onOpen={onOpen}
      onOpenFile={onFile}
      primaryAction={{ label: '项目文件', onClick: onProject }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '目标与续行' }));
  expect(onOpen).toHaveBeenCalledWith('goals');
  fireEvent.click(screen.getByRole('button', { name: '项目文件' }));
  expect(onProject).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '打开文档' }));
  expect(onFile).toHaveBeenCalledOnce();
  expect(screen.queryByText('变更')).toBeNull();
  expect(screen.queryByText('更多工具')).toBeNull();
  view.rerender(
    <SessionTabStart
      hasSession
      localMobile
      goalsAvailable={false}

      onOpen={onOpen}
      onOpenFile={onFile}
    />
  );
  expect(screen.queryByText('目标与续行')).toBeNull();
});

it('focuses only the active browser address and restores the latest page after Escape', () => {
  const navigate = vi.fn();
  function Tabs({ url, readOnly = false }: { url: string; readOnly?: boolean }) {
    return (
      <SessionTabs
        tabs={['first', 'second'].map((key) => ({
          key,
          kind: 'interaction-resource',
          resourceKind: 'browser',
          resourceId: key,
          title: key,
          url: key === 'first' ? 'https://other.test/' : url
        }))}
        active="second"
        full={false}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onHide={vi.fn()}
        documentPane={null}
        renderTab={(tab) =>
          tab.kind === 'interaction-resource' && (
            <BrowserToolbar address={tab.url!} onNavigate={navigate} readOnly={readOnly} />
          )
        }
      />
    );
  }
  const original = 'https://example.test/news?q=test';
  const view = render(<Tabs url={original} />);
  const tab = screen.getByRole('tab', { name: 'second' });
  expect(tab.title).toContain('example.test');
  fireEvent.keyDown(tab, { key: 'l', metaKey: true });
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: '浏览器地址' });
  expect(document.activeElement).toBe(input);
  expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe(original);
  fireEvent.change(input, { target: { value: 'pending.test' } });
  const latest = 'https://updated.test:8443/path';
  view.rerender(<Tabs url={latest} />);
  expect(input.value).toBe('pending.test');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(input.value).toBe(latest);
  expect(screen.getByText('updated.test:8443')).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();

  view.rerender(<Tabs url={latest} readOnly />);
  fireEvent.keyDown(tab, { key: 'l', ctrlKey: true });
  const observerInput = screen.getByRole<HTMLInputElement>('textbox', { name: '浏览器地址' });
  expect(document.activeElement).toBe(observerInput);
  expect(observerInput.readOnly).toBe(true);
  fireEvent.submit(observerInput.form!);
  expect(navigate).not.toHaveBeenCalled();
});

it('renders the new-tab control as a strip-tail button, never as a guide tab', () => {
  const props = {
    tabs: [{ key: 'start:1', kind: 'start' as const, title: '新标签页' }],
    active: 'start:1',
    full: false,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onCloseMany: vi.fn(),
    onNew: vi.fn(),
    onHide: vi.fn(),
    renderTab: () => null,
    documentPane: null
  };
  const mounted = render(<SessionTabs {...props} />);
  // The guide is a function state opened by the "+" button; it never renders
  // as a tab, and the "+" stays available (a click refocuses the guide).
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.getByRole('button', { name: '新建标签页' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '关闭标签页：新标签页' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
  expect(props.onHide).toHaveBeenCalledOnce();
  mounted.rerender(
    <SessionTabs
      {...props}
      tabs={[{ key: 'browser', kind: 'browser', title: '浏览器' }]}
      active="browser"
    />
  );
  expect(screen.getByRole('button', { name: '新建标签页' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '关闭标签页：浏览器' })).toBeTruthy();
});

it('retries a failed browser restore and a disconnected session from the same notice', () => {
  const reconnect = vi.fn();
  const reopen = vi.fn();
  render(
    <LoadFailureScope summary="部分内容暂时无法加载">
      <LoadFailure primary title="会话连接已中断" onRetry={reconnect} />
      <SessionTabs
        tabs={[
          {
            key: 'browser',
            kind: 'interaction-resource',
            resourceKind: 'browser',
            resourceId: 'browser',
            title: '浏览器'
          }
        ]}
        active="browser"
        full={false}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onHide={vi.fn()}
        documentPane={null}
        renderTab={() => <LoadFailure title="未能重新打开网页" onRetry={reopen} />}
      />
    </LoadFailureScope>
  );
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getByRole('alert').textContent).toContain('会话连接已中断');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(reconnect).toHaveBeenCalledOnce();
  expect(reopen).toHaveBeenCalledOnce();
});

it('keeps the conversation and other tabs usable when one tab fails to render', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const select = vi.fn();
  function Broken(): never {
    throw new Error('terminal import failed');
  }
  try {
    render(
      <>
        <input aria-label="会话草稿" defaultValue="保留草稿" />
        <SessionTabs
          tabs={[
            { key: 'bad', kind: 'start', title: '故障标签' },
            { key: 'good', kind: 'goals', title: '目标' }
          ]}
          active="bad"
          full={false}
          onSelect={select}
          onClose={vi.fn()}
          onHide={vi.fn()}
          documentPane={null}
          renderTab={(tab) => (tab.key === 'bad' ? <Broken /> : <p>目标内容</p>)}
        />
      </>
    );
    expect(screen.getByRole('textbox', { name: '会话草稿' }).getAttribute('value')).toBe(
      '保留草稿'
    );
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '目标' }));
    expect(select).toHaveBeenCalledWith('good');
  } finally {
    log.mockRestore();
  }
});

it('switches between documents with the keyboard while the guide stays unconsumed', async () => {
  const latest: { current?: { tabs: { kind: string }[] } } = { current: undefined };
  function Workspace() {
    const tabs = useSessionTabs('keyboard-replace');
    latest.current = tabs;
    return (
      <>
        <button
          onClick={() => {
            tabs.open({
              key: 'document:word',
              kind: 'document',
              title: '阅读.docx',
              file: { documentId: 'word', name: '阅读.docx' }
            });
            tabs.open({
              key: 'document:notes',
              kind: 'document',
              title: '写作.docx',
              file: { documentId: 'notes', name: '写作.docx' }
            });
            tabs.newTab();
          }}
        >
          准备标签
        </button>
        <SessionTabs
          {...tabs}
          onSelect={(key) => tabs.open(tabs.tabs.find((tab) => tab.key === key)!)}
          onClose={tabs.close}
          onHide={tabs.hide}
          documentPane={null}
          renderTab={() => null}
        />
      </>
    );
  }
  render(<Workspace />);
  fireEvent.click(screen.getByRole('button', { name: '准备标签' }));
  // The guide holds the panel but is absent from the strip; keyboard
  // navigation moves across the real tabs only, without consuming the guide.
  expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
    '阅读.docx',
    '写作.docx'
  ]);
  const first = screen.getByRole('tab', { name: '阅读.docx' });
  first.focus();
  await act(async () => fireEvent.keyDown(first, { key: 'ArrowRight' }));
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: '写作.docx' }));
  // The guide survives the navigation; only an explicit open consumes it.
  expect(latest.current?.tabs.some((tab) => tab.kind === 'start')).toBe(true);
});

it('keeps tab navigation and actions reachable when widening the workspace', () => {
  const props = {
    tabs: [{ key: 'goals', kind: 'goals' as const, title: '目标与续行' }],
    active: 'goals',
    full: false,
    onNew: vi.fn(),
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onHide: vi.fn(),
    documentPane: null,
    renderTab: () => null,
    resize: { width: 400, min: 360, max: 800, onResize: vi.fn(), onReset: vi.fn() }
  };
  const mounted = render(<SessionTabs {...props} />);
  const list = screen.getByRole('tablist', { name: '协作内容' });
  let available = 291;
  Object.defineProperty(list, 'clientWidth', { get: () => available });
  Object.defineProperty(list, 'scrollWidth', { get: () => 454 });
  list.parentElement!.style.columnGap = '4px';
  mounted.rerender(<SessionTabs {...props} resize={{ ...props.resize, width: 456 }} />);
  const menu = screen.getByRole('button', { name: '打开标签页菜单' });
  menu.getBoundingClientRect = () => ({ width: 32 }) as DOMRect;
  available = 435;
  mounted.rerender(<SessionTabs {...props} resize={{ ...props.resize, width: 600 }} />);
  expect(screen.getByRole('button', { name: '打开标签页菜单' })).toBeTruthy();
});

it('keeps keyboard focus on the requested tab identity when tabs reorder during an open', async () => {
  let finish!: () => void;
  const a = {
    key: 'a',
    kind: 'document' as const,
    title: '甲.docx',
    file: { name: '甲.docx', documentId: 'a' }
  };
  const b = {
    key: 'b',
    kind: 'document' as const,
    title: '乙.docx',
    file: { name: '乙.docx', documentId: 'b' }
  };
  const c = {
    key: 'c',
    kind: 'document' as const,
    title: '丙.docx',
    file: { name: '丙.docx', documentId: 'c' }
  };
  const props = {
    scopeToken: {},
    tabs: [a, b, c],
    active: 'a',
    full: false,
    onSelect: () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    onClose: vi.fn(),
    onHide: vi.fn(),
    documentPane: null,
    renderTab: () => null
  };
  const mounted = render(<SessionTabs {...props} />);
  const origin = screen.getByRole('tab', { name: '甲.docx' });
  origin.focus();
  fireEvent.keyDown(origin, { key: 'ArrowRight' });
  mounted.rerender(<SessionTabs {...props} tabs={[a, c, b]} active="b" />);
  await act(async () => finish());
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: '乙.docx' }));
});

it('does not reclaim keyboard focus after the user enters the conversation or changes task', async () => {
  let finish!: () => void;
  const tabs = [
    {
      key: 'a',
      kind: 'document' as const,
      title: '甲.docx',
      file: { name: '甲.docx', documentId: 'a' }
    },
    {
      key: 'b',
      kind: 'document' as const,
      title: '乙.docx',
      file: { name: '乙.docx', documentId: 'b' }
    }
  ];
  const props = {
    tabs,
    active: 'a',
    full: false,
    onSelect: () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    onClose: vi.fn(),
    onHide: vi.fn(),
    documentPane: null,
    renderTab: () => null
  };
  const firstScope = {};
  const workspace = (scopeToken: object) => (
    <>
      <input aria-label="对话输入" />
      <SessionTabs {...props} scopeToken={scopeToken} />
    </>
  );
  const mounted = render(workspace(firstScope));
  const origin = screen.getByRole('tab', { name: '甲.docx' });
  origin.focus();
  fireEvent.keyDown(origin, { key: 'ArrowRight' });
  const composer = screen.getByRole('textbox', { name: '对话输入' });
  composer.focus();
  await act(async () => finish());
  expect(document.activeElement).toBe(composer);
  origin.focus();
  fireEvent.keyDown(origin, { key: 'ArrowRight' });
  mounted.rerender(workspace({}));
  await act(async () => finish());
  expect(document.activeElement).toBe(origin);
});

it('deduplicates resources, retains other versions, and preserves the destination when a source panel dismisses', () => {
  const { result } = renderHook(() => useSessionTabs('session-one'));
  act(() => result.current.openTool('changes'));
  const file = {
    key: 'file:v1',
    kind: 'artifact' as const,
    title: '方案',
    resourceId: 'file',
    versionRef: 'v1'
  };
  act(() => {
    result.current.open(file);
    result.current.hideIfActive('changes');
  });
  expect(result.current.active).toBe('file:v1');
  act(() => result.current.open(file));
  act(() => result.current.open({ ...file, key: 'file:v2', versionRef: 'v2' }));
  expect(result.current.tabs).toHaveLength(3);
  act(() => result.current.close('file:v2'));
  expect(result.current.active).toBe('file:v1');
  act(() => result.current.hide());
  expect(result.current.tabs).toHaveLength(2);
  expect(result.current.active).toBeNull();
});

it('clears tabs between conversations and leaves full view when the last tab closes', () => {
  const { result, rerender } = renderHook(({ scope }) => useSessionTabs(scope), {
    initialProps: { scope: 'one' }
  });
  act(() => result.current.newTab(true));
  act(() =>
    result.current.openTool('browser', {
      replaceTab: result.current.captureTarget(result.current.active!)
    })
  );
  expect(result.current.full).toBe(true);
  act(() => result.current.close(result.current.active!));
  expect(result.current.full).toBe(false);
  act(() => result.current.openTool('goals'));
  rerender({ scope: 'two' });
  expect(result.current.tabs).toEqual([]);
  rerender({ scope: 'one' });
  expect(result.current.tabs).toEqual([]);
});

it('keeps panel drafts mounted while switching and hiding; supports keyboard tab navigation', () => {
  function Workspace() {
    const tabs = useSessionTabs('one');
    return (
      <>
        <button onClick={() => tabs.openTool('goals')}>打开目标</button>
        <button onClick={() => tabs.openTool('changes')}>打开变更</button>
        <SessionTabs
          {...tabs}
          onSelect={tabs.select}
          onClose={tabs.close}
          onHide={tabs.hide}
          onRestore={() => {
            if (tabs.resumeKey) void tabs.select(tabs.resumeKey);
          }}
          onNew={tabs.newTab}
          onToggleFull={tabs.toggleFull}
          documentPane={null}
          renderTab={(tab) => <input aria-label={tab.title + '草稿'} defaultValue="" />}
        />
      </>
    );
  }
  render(<Workspace />);
  fireEvent.click(screen.getByText('打开目标'));
  fireEvent.change(screen.getByLabelText('目标与续行草稿'), { target: { value: '保留内容' } });
  fireEvent.click(screen.getByText('打开变更'));
  fireEvent.keyDown(screen.getByRole('tab', { name: '产物与变更' }), { key: 'ArrowLeft' });
  expect(screen.getByRole('tab', { name: '目标与续行' }).getAttribute('aria-selected')).toBe(
    'true'
  );
  expect(screen.getByLabelText('目标与续行草稿')).toHaveProperty('value', '保留内容');
  fireEvent.click(screen.getByRole('button', { name: '展开为完整视图' }));
  expect(screen.getByLabelText('目标与续行草稿')).toHaveProperty('value', '保留内容');
  fireEvent.click(screen.getByRole('button', { name: '恢复左右分栏' }));
  expect(screen.getByLabelText('目标与续行草稿')).toHaveProperty('value', '保留内容');
  fireEvent.click(screen.getByRole('button', { name: '收起标签页' }));
  // 收起态渲染右缘药丸：展开钮可恢复面板。
  expect(screen.queryByRole('tablist')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开面板' }));
  expect(screen.getByRole('tablist')).toBeTruthy();
  expect(screen.getByRole('tab', { name: '目标与续行' })).toBeTruthy();
  fireEvent.click(screen.getByText('打开目标'));
  expect(screen.getByLabelText('目标与续行草稿')).toBeTruthy();
});

it('bounds separator keyboard resizing and supports reset', () => {
  const onResize = vi.fn(),
    onReset = vi.fn();
  render(
    <SessionTabs
      tabs={[{ key: 'start', kind: 'start', title: '新标签页' }]}
      active="start"
      full={false}
      resize={{ width: 600, min: 360, max: 800, onResize, onReset }}
      onSelect={() => {}}
      onClose={() => {}}
      onHide={() => {}}
      onNew={() => {}}
      onToggleFull={() => {}}
      documentPane={null}
      renderTab={() => null}
    />
  );
  const separator = screen.getByRole('separator');
  fireEvent.keyDown(separator, { key: 'ArrowLeft', shiftKey: true });
  expect(onResize).toHaveBeenLastCalledWith(680);
  fireEvent.keyDown(separator, { key: 'Home' });
  expect(onResize).toHaveBeenLastCalledWith(360);
  fireEvent.keyDown(separator, { key: 'End' });
  expect(onResize).toHaveBeenLastCalledWith(800);
  fireEvent.doubleClick(separator);
  expect(onReset).toHaveBeenCalledOnce();
});

it('opens shortcuts on demand without loading runtime artifacts on the home', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  const onOpen = vi.fn();
  const onOpenFile = vi.fn();
  try {
    render(
      <SessionTabStart
        hasSession
        {...sessionResourceGuide?.(onOpen)}
        onOpen={onOpen}
        onOpenFile={onOpenFile}
      />
    );
    expect(screen.getByRole('region', { name: '标签页首页' })).toBeTruthy();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('button', { name: '收藏夹' })).toBeNull();
    expect(screen.queryByLabelText('本次对话的产物')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    for (const [label, kind] of [
      ['变更', 'changes'],
      ['浏览器', 'browser'],
      ['电脑操作', 'computer'],
      ['目标与续行', 'goals'],
      ['会话分支', 'fork'],
      ['参与与权限', 'participants']
    ]) {
      if (kind === 'changes' || kind === 'browser')
        fireEvent.click(screen.getByRole('button', { name: label }));
      else {
        fireEvent.click(screen.getByRole('button', { name: '更多工具' }));
        fireEvent.click(await screen.findByRole('menuitem', { name: label }));
      }
      expect(onOpen).toHaveBeenLastCalledWith(kind);
    }
    fireEvent.click(screen.getByRole('button', { name: '打开文档' }));
    expect(onOpenFile).toHaveBeenCalledOnce();
  } finally {
    fetch.mockRestore();
  }
});

it('keeps document tools without exposing browser or computer controls on a host without interaction resources', async () => {
  viewport.compact = true;
  const onOpenFile = vi.fn();
  render(
    <SessionTabStart
      hasSession

      onOpen={vi.fn()}
      onOpenFile={onOpenFile}
    />
  );
  expect(screen.queryByRole('button', { name: '浏览器' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开文档' }));
  expect(onOpenFile).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '更多工具' }));
  expect(await screen.findByRole('menuitem', { name: '目标与续行' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: '电脑操作' })).toBeNull();
});

it('hides unavailable shortcuts for drafts', async () => {
  const props = { onOpen: vi.fn(), onOpenFile: vi.fn() };
  const view = render(<SessionTabStart {...props} hasSession={false} />);
  expect(screen.queryByRole('button', { name: '收藏夹' })).toBeNull();
  for (const name of ['目标与续行', '会话分支', '参与与权限']) {
    expect(screen.queryByRole('button', { name })).toBeNull();
  }
  expect(screen.getAllByRole('button').every((button) => !button.hasAttribute('disabled'))).toBe(
    true
  );
  view.rerender(<SessionTabStart {...props} hasSession />);
  fireEvent.click(screen.getByRole('button', { name: '更多工具' }));
  expect(await screen.findByRole('menuitem', { name: '参与与权限' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: '目标与续行' }));
  expect(props.onOpen).toHaveBeenCalledWith('goals');
});

it('releases drag interaction on cancellation, lost capture and full view without further resizing', () => {
  const onResize = vi.fn();
  const props = {
    tabs: [{ key: 'start', kind: 'start' as const, title: '新标签页' }],
    active: 'start',
    full: false,
    resize: { width: 600, min: 360, max: 800, onResize, onReset: vi.fn() },
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onHide: vi.fn(),
    documentPane: null,
    renderTab: () => null
  };
  const view = render(<SessionTabs {...props} />);
  const separator = screen.getByRole('separator');
  Object.assign(separator, { setPointerCapture: vi.fn() });
  const pointer = (type: string, x: number) =>
    fireEvent(separator, new MouseEvent(type, { bubbles: true, button: 0, clientX: x }));
  const workspace = screen.getByRole('complementary', { name: '工具面板' });
  for (const ending of ['pointercancel', 'lostpointercapture']) {
    pointer('pointerdown', 600);
    expect(workspace.getAttribute('data-resizing')).toBe('true');
    pointer('pointermove', 100);
    expect(onResize).toHaveBeenLastCalledWith(800);
    pointer(ending, 100);
    expect(workspace.getAttribute('data-resizing')).toBe('false');
    onResize.mockClear();
    pointer('pointermove', 400);
    expect(onResize).not.toHaveBeenCalled();
  }
  pointer('pointerdown', 600);
  view.rerender(<SessionTabs {...props} full />);
  expect(screen.queryByRole('separator')).toBeNull();
  expect(workspace.getAttribute('data-resizing')).toBe('false');
  view.rerender(<SessionTabs {...props} />);
  fireEvent(
    screen.getByRole('separator'),
    new MouseEvent('pointermove', { bubbles: true, clientX: 400 })
  );
  expect(onResize).not.toHaveBeenCalled();
});

it.each(['button', 'middle'] as const)(
  'keeps a guarded background tab and deduplicates %s close requests until the decision resolves',
  async (method) => {
    let decide!: (allow: boolean) => void;
    const guard = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          decide = resolve;
        })
    );
    function Workspace() {
      const tabs = useSessionTabs('guarded');
      return (
        <>
          <button onClick={() => tabs.openTool('goals')}>目标</button>
          <button onClick={() => tabs.openTool('changes')}>变更</button>
          <SessionTabs
            {...tabs}
            onSelect={tabs.select}
            onClose={async (key) => {
              if (await guard()) tabs.close(key);
            }}
            onHide={tabs.hide}
            documentPane={null}
            renderTab={(tab) => <input aria-label={`${tab.title}草稿`} />}
          />
        </>
      );
    }
    render(<Workspace />);
    fireEvent.click(screen.getByText('目标'));
    fireEvent.change(screen.getByLabelText('目标与续行草稿'), { target: { value: '未保存草稿' } });
    fireEvent.click(screen.getByText('变更'));
    const close = screen.getByRole('button', { name: '关闭标签页：目标与续行' });
    const requestClose = () =>
      method === 'button'
        ? fireEvent.click(close)
        : fireEvent(
            screen.getByRole('tab', { name: '目标与续行' }),
            new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })
          );
    requestClose();
    requestClose();
    expect(guard).toHaveBeenCalledTimes(1);
    await act(async () => decide(false));
    expect(screen.getByRole('tab', { name: '产物与变更' }).getAttribute('aria-selected')).toBe(
      'true'
    );
    fireEvent.click(screen.getByRole('tab', { name: '目标与续行' }));
    expect(screen.getByLabelText('目标与续行草稿')).toHaveProperty('value', '未保存草稿');
    close.focus();
    fireEvent.click(close);
    await act(async () => decide(true));
    expect(screen.queryByRole('tab', { name: '目标与续行' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '产物与变更' }));
  }
);

it('closes a group in one state update and chooses an existing adjacent tab', () => {
  const { result } = renderHook(() => useSessionTabs('batch'));
  act(() => {
    for (const key of ['a', 'b', 'c', 'd'])
      result.current.open({ key, kind: 'project-file', projectId: 'p', path: key, title: key });
    result.current.select('b');
  });
  act(() => result.current.closeMany(['a', 'c']));
  expect(result.current.active).toBe('b');
  expect(result.current.tabs.map((tab) => tab.key)).toEqual(['b', 'd']);
  act(() => result.current.closeMany(['b']));
  expect(result.current.active).toBe('d');
  act(() => {
    result.current.toggleFull();
    result.current.closeMany(['d']);
  });
  // The kept files main tab takes over once the last tab closes: the emptied
  // container survives the group close and the workspace lands on its empty
  // state instead of hiding.
  expect(result.current.active).toBe('editor-container');
  expect(result.current.full).toBe(false);
});

it('runs a background tab context command against that tab without selecting it', async () => {
  const onSelect = vi.fn(),
    onCloseMany = vi.fn();
  render(
    <SessionTabs
      // Tool-kind fixtures: the strip only renders real tabs (the start guide
      // is a strip-tail "+" affordance, not a tab).
      tabs={['a', 'b', 'c'].map((key) => ({ key, kind: 'goals' as const, title: key }))}
      active="a"
      full={false}
      onSelect={onSelect}
      onClose={vi.fn()}
      onCloseMany={onCloseMany}
      onHide={vi.fn()}
      documentPane={null}
      renderTab={() => null}
    />
  );
  fireEvent.contextMenu(screen.getByRole('tab', { name: 'b' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '关闭右侧标签页' }));
  expect(onCloseMany).toHaveBeenCalledWith(['c']);
  expect(onSelect).not.toHaveBeenCalled();
});

it('reorders by keyboard without remounting editors or changing the selected resource', () => {
  function Workspace() {
    const tabs = useSessionTabs('sort');
    return (
      <>
        <button
          onClick={() => {
            tabs.openTool('goals');
            tabs.openTool('changes');
          }}
        >
          准备
        </button>
        <SessionTabs
          {...tabs}
          onSelect={tabs.select}
          onClose={tabs.close}
          onHide={tabs.hide}
          onReorder={tabs.reorder}
          documentPane={null}
          renderTab={(tab) => <input aria-label={tab.title + '内容'} />}
        />
      </>
    );
  }
  render(<Workspace />);
  fireEvent.click(screen.getByText('准备'));
  fireEvent.change(screen.getByLabelText('产物与变更内容'), { target: { value: 'local draft' } });
  const input = screen.getByLabelText('产物与变更内容');
  fireEvent.keyDown(screen.getByRole('tab', { name: '产物与变更' }), {
    key: 'ArrowLeft',
    altKey: true,
    shiftKey: true
  });
  expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
    '产物与变更',
    '目标与续行'
  ]);
  expect(screen.getByLabelText('产物与变更内容')).toBe(input);
  expect(input).toHaveProperty('value', 'local draft');
  expect(screen.getByRole('tab', { name: '产物与变更' }).getAttribute('aria-selected')).toBe(
    'true'
  );
});

it('keeps focus in the editor the user entered while a previous tab was closing', async () => {
  let finish!: () => void;
  function Workspace() {
    const tabs = useSessionTabs('close-focus');
    return (
      <>
        <button
          onClick={() => {
            tabs.openTool('goals');
            tabs.openTool('changes');
          }}
        >
          准备
        </button>
        <SessionTabs
          {...tabs}
          onSelect={tabs.select}
          onClose={async (key) => {
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
            tabs.close(key);
          }}
          onHide={tabs.hide}
          documentPane={null}
          renderTab={(tab) => <input aria-label={tab.title + '正文'} />}
        />
      </>
    );
  }
  render(<Workspace />);
  fireEvent.click(screen.getByText('准备'));
  const close = screen.getByRole('button', { name: '关闭标签页：产物与变更' });
  close.focus();
  fireEvent.click(close);
  fireEvent.click(screen.getByRole('tab', { name: '目标与续行' }));
  const editor = screen.getByLabelText('目标与续行正文');
  editor.focus();
  await act(async () => finish());
  expect(document.activeElement).toBe(editor);
});

it('allows closes in a new conversation while an old close waits, without releasing the new close lock', async () => {
  const finishes: (() => void)[] = [];
  const wait = vi.fn(() => new Promise<void>((resolve) => finishes.push(resolve)));
  function Workspace({ scope }: { scope: string }) {
    const tabs = useSessionTabs(scope);
    return (
      <>
        <button onClick={() => tabs.openTool('goals')}>准备</button>
        <SessionTabs
          {...tabs}
          onSelect={tabs.select}
          onClose={async (key) => {
            await wait();
            tabs.close(key);
          }}
          onHide={tabs.hide}
          documentPane={null}
          renderTab={() => null}
        />
      </>
    );
  }
  const view = render(<Workspace scope="old" />);
  fireEvent.click(screen.getByText('准备'));
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：目标与续行' }));
  view.rerender(<Workspace scope="new" />);
  fireEvent.click(screen.getByText('准备'));
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：目标与续行' }));
  expect(wait).toHaveBeenCalledTimes(2);
  await act(async () => finishes[0]!());
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页：目标与续行' }));
  expect(wait).toHaveBeenCalledTimes(2);
  await act(async () => finishes[1]!());
  expect(screen.queryByRole('tab')).toBeNull();
});

it('opens project files and changes directly and keeps session artifacts separately reachable', async () => {
  const onOpen = vi.fn();
  const files = vi.fn();
  const changes = vi.fn();
  render(
    <SessionTabStart
      hasSession
      onOpen={onOpen}
      onOpenFile={vi.fn()}
      primaryAction={{ label: '项目文件', onClick: files }}
      openChanges={changes}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '项目文件' }));
  fireEvent.click(screen.getByRole('button', { name: '变更' }));
  expect(files).toHaveBeenCalledOnce();
  expect(changes).toHaveBeenCalledOnce();
  expect(onOpen).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('更多工具'));
  fireEvent.click(await screen.findByRole('menuitem', { name: '会话产物' }));
  expect(onOpen).toHaveBeenCalledWith('changes');
});

it('retains the same editor and draft when moving between desktop tabs and the phone drawer', () => {
  const props = {
    tabs: [{ key: 'goals', kind: 'goals' as const, title: '目标与续行' }],
    active: 'goals',
    full: false,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onHide: vi.fn(),
    documentPane: null,
    renderTab: () => <input aria-label="草稿" defaultValue="" />
  };
  const view = render(<SessionTabs {...props} />);
  const editor = screen.getByRole<HTMLInputElement>('textbox', { name: '草稿' });
  fireEvent.change(editor, { target: { value: '尚未保存的内容' } });
  viewport.compact = true;
  view.rerender(<SessionTabs {...props} />);
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.getByRole('textbox', { name: '草稿' })).toBe(editor);
  expect(editor.value).toBe('尚未保存的内容');
  viewport.compact = false;
  view.rerender(<SessionTabs {...props} />);
  expect(screen.getByRole('tablist')).toBeTruthy();
  expect(screen.getByRole('textbox', { name: '草稿' })).toBe(editor);
  expect(editor.value).toBe('尚未保存的内容');
});
