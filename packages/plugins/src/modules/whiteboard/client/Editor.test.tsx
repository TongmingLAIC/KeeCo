import { act, cleanup, render, screen } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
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
