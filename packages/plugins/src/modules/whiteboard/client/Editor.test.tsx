import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { formatDateTime } from '@keeco/shared/dateTime';
import type { Whiteboard } from '../model';

vi.mock('@keeco/shared/api/client', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
// The drawing surface is a real Excalidraw canvas; these cases only observe how
// often the editor accepts a polled snapshot, so the surface stays out of scope.
vi.mock('./Canvas', () => ({ WhiteboardCanvas: () => null }));

import { apiGet } from '@keeco/shared/api/client';
import WhiteboardEditor from './Editor';

const board = (version: number, title = 'Board'): Whiteboard => ({
  id: 'board-1',
  ownerId: 'user-1',
  title,
  version,
  objects: [],
  operations: [],
  scopes: [],
  notes: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
});

// Every answer is a fresh object, the way a JSON response would be: the editor
// cannot lean on object identity to notice that nothing changed.
const answerWith = (...snapshots: Whiteboard[]) => {
  const get = vi.mocked(apiGet);
  let index = 0;
  get.mockImplementation((async (path: string) =>
    path.includes('/whiteboards/board-1')
      ? structuredClone(snapshots[Math.min(index++, snapshots.length - 1)])
      : { items: [], nextCursor: null }) as never);
};

const mount = async () => {
  let commits = 0;
  render(
    <Profiler id="whiteboard" onRender={() => commits++}>
      <WhiteboardEditor
        boardId="board-1"
        tabKey="tab"
        onOpen={() => {}}
        onAsk={() => {}}
        registerGuard={() => {}}
      />
    </Profiler>
  );
  await act(async () => await vi.advanceTimersByTimeAsync(0));
  return { commits: () => commits };
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

// The editor polls its board every 1.8s. A snapshot whose version is already on
// screen carries no new information, so accepting it only buys a fresh object
// identity and a full canvas re-render on every poll (#720 item 7).
it('does not re-render when a poll returns the version already on screen', async () => {
  vi.useFakeTimers();
  answerWith(board(3));
  const editor = await mount();
  const afterLoad = editor.commits();
  await act(async () => await vi.advanceTimersByTimeAsync(1800 * 3));
  expect(vi.mocked(apiGet).mock.calls.length).toBe(4);
  expect(editor.commits()).toBe(afterLoad);
});

it('renders the newer board when a poll returns a higher version', async () => {
  vi.useFakeTimers();
  answerWith(board(3), board(4, 'Board renamed'));
  const editor = await mount();
  const afterLoad = editor.commits();
  await act(async () => await vi.advanceTimersByTimeAsync(1800));
  expect(editor.commits()).toBeGreaterThan(afterLoad);
  expect(screen.getByTitle('Board renamed')).toBeDefined();
});

// The library list shows each board's last update; the open board header must
// keep that same fact instead of dropping it once the board is opened.
it('shows the board last update in the header, matching the library list', async () => {
  vi.useFakeTimers();
  const stamped = { ...board(2, 'Board'), updatedAt: '2026-12-05T10:00:00.000Z' };
  answerWith(stamped);
  render(
    <WhiteboardEditor
      boardId="board-1"
      tabKey="tab"
      onOpen={() => {}}
      onAsk={() => {}}
      registerGuard={() => {}}
    />
  );
  await act(async () => await vi.advanceTimersByTimeAsync(0));
  const header = document.querySelector('.wb-header')!;
  expect(header.querySelector('time[datetime="2026-12-05T10:00:00.000Z"]')).toBeTruthy();
});

// An operation records when it happened; the history panel is the only place a
// reader can place an edit in time, so the stored timestamp has to be shown.
it('shows when each change was made in the history panel', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  const history = board(2, 'Board');
  history.operations = [
    {
      id: 'op-1',
      key: 'edit',
      digest: 'digest',
      version: 2,
      at: '2026-12-03T09:30:00.000Z',
      source: 'human',
      before: [],
      after: [
        {
          id: 'object-1',
          version: 1,
          kind: 'rect',
          x: 0,
          y: 0,
          width: 10,
          height: 10,
          text: '',
          stroke: '#334155',
          fill: 'none',
          lineWidth: 2,
          fontSize: 18,
          points: [],
          locked: false
        }
      ]
    }
  ];
  answerWith(history);
  render(
    <WhiteboardEditor
      boardId="board-1"
      tabKey="tab"
      onOpen={() => {}}
      onAsk={() => {}}
      registerGuard={() => {}}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '白板菜单' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '历史' }));
  expect(await screen.findByText(formatDateTime('2026-12-03T09:30:00.000Z'))).toBeDefined();
});
