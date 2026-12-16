import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import WhiteboardsPage from './WhiteboardsPage';
import WhiteboardEditor from '../../../../packages/plugins/src/modules/whiteboard/client/Editor';
import type { Whiteboard } from '../../../../packages/plugins/src/modules/whiteboard/model';
// Canvas graphics engine requires a browser renderer; the original library/Editor stays real.
vi.mock('../../../../packages/plugins/src/modules/whiteboard/client/Canvas', () => ({
  WhiteboardCanvas: () => null
}));
const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
beforeEach(() => vi.resetAllMocks());
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<object>()),
  apiGet: api.get,
  apiCommand: api.command
}));
function Location() {
  const l = useLocation();
  return <output aria-label="location">{l.pathname + l.search}</output>;
}
it('opens the original library without creating content and returns to the original store query', async () => {
  api.get.mockResolvedValue({ items: [], nextCursor: null });
  render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: '/whiteboards',
          state: { returnTo: '/market/plugins?q=board' }
        }
      ]}
    >
      <WhiteboardsPage />
      <Location />
    </MemoryRouter>
  );
  await screen.findByRole('region', { name: '白板目录' });
  expect(api.command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe('/market/plugins?q=board')
  );
});
it('opens the create dialog from the catalog without creating a board before confirmation', async () => {
  api.get.mockResolvedValue({ items: [], nextCursor: null });
  render(
    <MemoryRouter
      initialEntries={[
        { pathname: '/whiteboards', state: { create: true, returnTo: '/market/plugins?q=board' } }
      ]}
    >
      <WhiteboardsPage />
    </MemoryRouter>
  );
  expect(await screen.findByRole('dialog', { name: '新建白板' })).toBeTruthy();
  expect(api.command).not.toHaveBeenCalled();
});

it('validates the backup and waits for confirmation before importing it', async () => {
  api.get.mockImplementation((path: string) =>
    Promise.resolve(
      path.endsWith('/imported')
        ? {
            id: 'imported',
            title: '复盘',
            version: 1,
            objects: [],
            notes: [],
            operations: [],
            scopes: []
          }
        : { items: [], nextCursor: null }
    )
  );
  api.command.mockResolvedValue({ id: 'imported', title: '复盘' });
  const { container } = render(
    <MemoryRouter initialEntries={['/whiteboards']}>
      <WhiteboardsPage />
      <Location />
    </MemoryRouter>
  );
  await screen.findByRole('region', { name: '白板目录' });
  const input = container.querySelector('input[type="file"]')!;
  const choose = (body: object) =>
    fireEvent.change(input, {
      target: { files: [{ name: 'plan.json', size: 300, text: async () => JSON.stringify(body) }] }
    });
  choose({});
  fireEvent.click(await screen.findByRole('button', { name: '重新选择文件' }));
  const backup = {
    format: 'keeco.whiteboard',
    schemaVersion: 1,
    title: '计划',
    sourceVersion: 1,
    objects: []
  };
  choose(backup);
  const title = await screen.findByRole('textbox', { name: '白板名称' });
  expect((title as HTMLInputElement).value).toBe('计划');
  expect(api.command).not.toHaveBeenCalled();
  fireEvent.change(title, { target: { value: '复盘' } });
  fireEvent.click(screen.getByRole('button', { name: '导入' }));
  await waitFor(() =>
    expect(api.command).toHaveBeenCalledWith('/api/v1/whiteboards/import', {
      ...backup,
      title: '复盘'
    })
  );
  await waitFor(() =>
    expect(screen.getByLabelText('location').textContent).toBe('/whiteboards?board=imported')
  );
});

it('opens the persisted board after creation completes under the navigation guard', async () => {
  let finish!: (board: object) => void;
  const board = {
    id: 'new-board',
    title: '未命名白板',
    version: 1,
    objects: [],
    operations: [],
    scopes: [],
    notes: []
  };
  api.get.mockImplementation(async (url: string) =>
    url.endsWith('/new-board') ? board : { items: [], nextCursor: null }
  );
  api.command.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const router = createMemoryRouter([{ path: '*', element: <WhiteboardsPage /> }], {
    initialEntries: ['/whiteboards']
  });
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByRole('button', { name: '创建白板' }));
  expect(api.command).not.toHaveBeenCalled();
  fireEvent.change(await screen.findByLabelText('名称'), { target: { value: '项目复盘' } });
  fireEvent.click(screen.getByRole('button', { name: '创建' }));
  await waitFor(() => expect(api.command).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  expect(router.state.location.pathname).toBe('/whiteboards');
  await act(async () => finish(board));
  await waitFor(() => expect(router.state.location.search).toBe('?board=new-board'));
});

it('does not send an old share receipt to the composer after switching boards', async () => {
  let receipt!: (value: unknown) => void;
  const board = (id: string): Whiteboard => ({
    id,
    title: id,
    version: 1,
    ownerId: 'owner',
    objects: [
      {
        id: 'shape',
        version: 1,
        kind: 'rect',
        x: 0,
        y: 0,
        width: 80,
        height: 80,
        text: '',
        stroke: '#111111',
        fill: 'none',
        lineWidth: 2,
        fontSize: 18,
        points: [],
        locked: false
      }
    ],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  });
  api.get.mockImplementation((path: string) => Promise.resolve(board(path.split('/').at(-1)!)));
  api.command.mockImplementation(
    () =>
      new Promise((resolve) => {
        receipt = resolve;
      })
  );
  const onAsk = vi.fn(),
    props = { tabKey: 'test', onOpen: vi.fn(), onAsk, registerGuard: vi.fn() };
  const view = render(<WhiteboardEditor boardId="old" {...props} />);
  await screen.findByTitle('old');
  fireEvent.click(screen.getByRole('button', { name: '添加到输入框' }));
  await waitFor(() => expect(api.command).toHaveBeenCalled());
  view.rerender(<WhiteboardEditor boardId="new" {...props} />);
  await screen.findByTitle('new');
  await act(async () => receipt({ attachmentId: 'server-attachment', boardVersion: 1 }));
  expect(onAsk).not.toHaveBeenCalled();
});
it('keeps the newly selected board when the previous board read arrives late', async () => {
  let oldRead!: (board: Whiteboard) => void;
  const board = (id: string, title: string, version: number): Whiteboard => ({
    id,
    title,
    version,
    ownerId: 'owner',
    objects: [],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  });
  api.get.mockImplementation((path: string) =>
    path.endsWith('/old')
      ? new Promise((resolve) => {
          oldRead = resolve;
        })
      : Promise.resolve(board('new', 'Current board', 1))
  );
  const props = { tabKey: 'test', onOpen: vi.fn(), onAsk: vi.fn(), registerGuard: vi.fn() };
  const view = render(<WhiteboardEditor boardId="old" {...props} />);
  view.rerender(<WhiteboardEditor boardId="new" {...props} />);
  await screen.findByTitle('Current board');
  await act(async () => oldRead(board('old', 'Stale board', 99)));
  expect(screen.queryByTitle('Stale board')).toBeNull();
  expect(screen.getByTitle('Current board')).toBeTruthy();
});
it('keeps unsaved title edits when browser Back would leave the whiteboard route', async () => {
  api.get.mockResolvedValue({
    id: 'board',
    title: 'Original',
    version: 1,
    ownerId: 'owner',
    objects: [],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  });
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <>
            <WhiteboardsPage />
            <Location />
          </>
        )
      }
    ],
    { initialEntries: ['/market?search=retained', '/whiteboards?board=board'], initialIndex: 1 }
  );
  render(<RouterProvider router={router} />);
  await screen.findByTitle('Original');
  fireEvent.click(screen.getByRole('button', { name: '白板菜单' }));
  fireEvent.click(await screen.findByText('重命名'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsaved title' } });
  await act(async () => {
    await router.navigate(-1);
  });
  expect(screen.getByLabelText('location').textContent).toBe('/whiteboards?board=board');
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Unsaved title');
});

it('does not download an awaited export after the editor unmounts', async () => {
  let exported!: (value: unknown) => void;
  const board = {
    id: 'board',
    title: 'Export board',
    version: 1,
    ownerId: 'owner',
    objects: [],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  };
  api.get.mockResolvedValue(board);
  api.command.mockImplementation(
    () =>
      new Promise((resolve) => {
        exported = resolve;
      })
  );
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const view = render(
    <WhiteboardEditor
      boardId="board"
      tabKey="test"
      onOpen={vi.fn()}
      onAsk={vi.fn()}
      registerGuard={vi.fn()}
    />
  );
  await screen.findByTitle('Export board');
  fireEvent.click(screen.getByRole('button', { name: '白板菜单' }));
  fireEvent.click(await screen.findByText('导出'));
  fireEvent.click(await screen.findByText('导出 SVG'));
  await waitFor(() => expect(api.command).toHaveBeenCalled());
  view.unmount();
  await act(async () => exported(board));
  expect(download).not.toHaveBeenCalled();
  download.mockRestore();
});
it('preserves the current board after share failure and retries with a durable attachment', async () => {
  const board = {
    id: 'board',
    title: 'Share board',
    version: 1,
    ownerId: 'owner',
    objects: [
      {
        id: 'shape',
        version: 1,
        kind: 'rect',
        x: 0,
        y: 0,
        width: 80,
        height: 80,
        text: '',
        stroke: '#111111',
        fill: 'none',
        lineWidth: 2,
        fontSize: 18,
        points: [],
        locked: false
      }
    ],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  };
  api.get.mockResolvedValue(board);
  api.command
    .mockRejectedValueOnce(new Error('暂时无法分享'))
    .mockResolvedValueOnce({ attachmentId: 'trusted-attachment', boardVersion: 1 });
  const onAsk = vi.fn();
  render(
    <WhiteboardEditor
      boardId="board"
      tabKey="test"
      onOpen={vi.fn()}
      onAsk={onAsk}
      registerGuard={vi.fn()}
    />
  );
  await screen.findByTitle('Share board');
  fireEvent.click(screen.getByRole('button', { name: '添加到输入框' }));
  await screen.findByText('暂时无法分享');
  expect(onAsk).not.toHaveBeenCalled();
  expect(screen.getByTitle('Share board')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '添加到输入框' }));
  await waitFor(() => expect(onAsk).toHaveBeenCalledWith('', undefined, ['trusted-attachment']));
  expect(screen.queryByText('暂时无法分享')).toBeNull();
});

it('allows the successful share handoff to the homepage through the data-router guard', async () => {
  api.get.mockResolvedValue({
    id: 'board',
    title: 'Handoff',
    version: 1,
    ownerId: 'owner',
    objects: [
      {
        id: 'shape',
        version: 1,
        kind: 'rect',
        x: 0,
        y: 0,
        width: 80,
        height: 80,
        text: '',
        stroke: '#111111',
        fill: 'none',
        lineWidth: 2,
        fontSize: 18,
        points: [],
        locked: false
      }
    ],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  });
  api.command.mockResolvedValue({ attachmentId: 'trusted', boardVersion: 1 });
  const router = createMemoryRouter(
    [
      { path: '/whiteboards', element: <WhiteboardsPage /> },
      { path: '/', element: <Location /> }
    ],
    { initialEntries: ['/whiteboards?board=board'] }
  );
  render(<RouterProvider router={router} />);
  await screen.findByTitle('Handoff');
  fireEvent.click(screen.getByRole('button', { name: '添加到输入框' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  expect(router.state.location.state.whiteboardPrefill.attachmentIds).toEqual(['trusted']);
});
it.each([false, true])(
  'retains the original uncertain share tuple when polling changes content: %s',
  async (changedContent) => {
    const board = {
      id: 'board',
      title: 'Retry',
      version: 1,
      ownerId: 'owner',
      objects: [
        {
          id: 'shape',
          version: 1,
          kind: 'rect',
          x: 0,
          y: 0,
          width: 80,
          height: 80,
          text: '',
          stroke: '#111111',
          fill: 'none',
          lineWidth: 2,
          fontSize: 18,
          points: [],
          locked: false
        }
      ],
      operations: [],
      scopes: [],
      notes: [],
      createdAt: '',
      updatedAt: ''
    };
    api.get.mockResolvedValueOnce(board).mockResolvedValue({
      ...board,
      version: 2,
      objects: changedContent
        ? [{ ...board.objects[0], text: 'Changed by another writer', version: 2 }]
        : board.objects
    });
    api.command
      .mockRejectedValueOnce(new Error('连接中断'))
      .mockResolvedValueOnce({ attachmentId: 'original-receipt', boardVersion: 2 });
    render(
      <WhiteboardEditor
        boardId="board"
        sessionId="session"
        tabKey="test"
        onOpen={vi.fn()}
        onAsk={vi.fn()}
        registerGuard={vi.fn()}
      />
    );
    await screen.findByTitle('Retry');
    fireEvent.click(screen.getByRole('button', { name: '添加到输入框' }));
    await screen.findByText('连接中断');
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2), { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: '添加到输入框' }));
    await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
    expect(api.command.mock.calls[1]![1]).toEqual(api.command.mock.calls[0]![1]);
  }
);

it('pauses 1800ms whiteboard polling while hidden and resumes immediately when visible', async () => {
  vi.useFakeTimers();
  const board: Whiteboard = {
    id: 'board',
    title: '白板',
    version: 1,
    ownerId: 'owner',
    objects: [],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  };
  api.get.mockResolvedValue(board);
  try {
    render(
      <WhiteboardEditor
        boardId="board"
        sessionId="session"
        tabKey="test"
        onOpen={vi.fn()}
        onAsk={vi.fn()}
        registerGuard={vi.fn()}
      />
    );
    await act(async () => {});
    expect(api.get).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7200);
    });
    expect(api.get).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {});
    expect(api.get).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1800);
    });
    expect(api.get).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('prevents a superseded board read from restarting polling and refreshes when returning visible mid-request', async () => {
  vi.useFakeTimers();
  const board = (id: string, title: string): Whiteboard => ({
    id,
    title,
    version: 1,
    ownerId: 'owner',
    objects: [],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  });
  let resolveOld!: (value: Whiteboard) => void;
  let resolveNew!: (value: Whiteboard) => void;
  let newCalls = 0;
  let oldCalls = 0;
  api.get.mockImplementation((path: string) => {
    if (path.endsWith('/old')) {
      oldCalls++;
      if (oldCalls === 1) {
        return new Promise((resolve) => {
          resolveOld = resolve;
        });
      }
      return Promise.resolve(board('old', 'Old'));
    }
    newCalls++;
    if (newCalls === 1) {
      return new Promise((resolve) => {
        resolveNew = resolve;
      });
    }
    return Promise.resolve(board('new', 'New'));
  });
  try {
    const props = {
      sessionId: 'session',
      tabKey: 'test',
      onOpen: vi.fn(),
      onAsk: vi.fn(),
      registerGuard: vi.fn()
    };
    const view = render(<WhiteboardEditor boardId="old" {...props} />);
    expect(oldCalls).toBe(1);

    // Rerender in place to board="new" while board="old" request is still pending.
    view.rerender(<WhiteboardEditor boardId="new" {...props} />);
    expect(newCalls).toBe(1);

    // Late resolution of superseded /old read must not schedule an orphan /old poll loop.
    await act(async () => {
      resolveOld(board('old', 'Old'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600);
    });
    expect(oldCalls).toBe(1);

    // Toggle hidden -> visible while /new is in-flight: must immediately refresh once /new settles.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => {
      resolveNew(board('new', 'New'));
    });
    expect(newCalls).toBe(2);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});

it('refreshes after saving when a pending read and save straddle visibility return', async () => {
  vi.useFakeTimers();
  const board: Whiteboard = {
    id: 'board',
    title: 'Original',
    version: 1,
    ownerId: 'owner',
    objects: [],
    operations: [],
    scopes: [],
    notes: [],
    createdAt: '',
    updatedAt: ''
  };
  let finishRead!: (value: Whiteboard) => void;
  let finishSave!: (value: Whiteboard) => void;
  api.get
    .mockResolvedValueOnce(board)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        })
    )
    .mockResolvedValue({ ...board, title: 'Remote edit', version: 3 });
  api.command.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishSave = resolve;
      })
  );
  try {
    render(
      <WhiteboardEditor
        boardId="board"
        sessionId="session"
        tabKey="test"
        onOpen={vi.fn()}
        onAsk={vi.fn()}
        registerGuard={vi.fn()}
      />
    );
    await act(async () => vi.advanceTimersByTimeAsync(1800));
    expect(api.get).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: '白板菜单' }));
    fireEvent.click(screen.getByText('重命名'));
    const title = screen.getByRole('textbox');
    fireEvent.change(title, { target: { value: 'Local edit' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(api.command).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => finishRead(board));
    expect(api.get).toHaveBeenCalledTimes(2);

    await act(async () => finishSave({ ...board, title: 'Local edit', version: 2 }));
    expect(api.get).toHaveBeenCalledTimes(3);
    expect(screen.getByTitle('Remote edit')).toBeTruthy();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  }
});
