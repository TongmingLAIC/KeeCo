import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SessionTimeline from './SessionTimeline';
import { initialSessionViewState, sessionViewReducer } from './sessionReducer';
import { listSessionHighlights } from '../../shared/api/highlights';
import { projectSessionFixture } from '../../shared/test/session-process';
import type { SessionDetail, SessionItemView } from './types';

vi.mock('../../shared/api/highlights', () => ({ listSessionHighlights: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});
const item = (id: string, kind: SessionItemView['kind'], text: string): SessionItemView => ({
  itemId: id,
  sessionId: 'session',
  kind,
  payload: { text },
  parentItemId: null,
  revision: 1,
  throughCursor: 'cur',
  audience: 'members'
});
const messages = projectSessionFixture([
  item('one', 'user_message', '第一次提问'),
  item('answer', 'agent_message', '第一轮回复'),
  item('two', 'user_message', '第二次提问'),
  item('three', 'user_message', '第三次提问'),
  item('four', 'user_message', '第四次提问'),
  item('five', 'user_message', '第五次提问'),
  item('six', 'user_message', '第六次提问')
]);
const detail: SessionDetail = {
  session: {
    id: 'session',
    title: '测试',
    lifecycle: 'open',
    revision: 1,
    controlRevision: 0,
    policyRevision: 1,
    stopEpoch: 0,
    mainRunId: null,
    createdAt: '',
    updatedAt: ''
  },
  role: 'owner',
  liveRun: null,
  inputs: [],
  eventHead: messages.length
};
const state = sessionViewReducer(initialSessionViewState, {
  type: 'detailLoaded',
  detail,
  items: messages
});
const fiveRounds = sessionViewReducer(initialSessionViewState, {
  type: 'detailLoaded',
  detail,
  items: messages.slice(0, -1)
});
const props = { state, draft: false, onSurfaceApplied: vi.fn() };
describe('conversation navigation', () => {
  it('waits for the sixth round before showing navigation in a complete conversation', () => {
    const view = render(<SessionTimeline {...props} state={fiveRounds} />);
    expect(screen.getByText('第一轮回复')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: '对话导航' })).toBeNull();

    view.rerender(<SessionTimeline {...props} />);
    const nav = screen.getByRole('navigation', { name: '对话导航' });
    expect(within(nav).getAllByRole('button')).toHaveLength(6);
  });

  it('offers older history without showing markers at the five-round threshold', () => {
    const load = vi.fn(async () => {});
    render(<SessionTimeline {...props} state={fiveRounds} hasOlder onLoadOlder={load} />);
    const nav = screen.getByRole('navigation', { name: '对话导航' });
    expect(within(nav).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(within(nav).getByRole('button', { name: '加载更早的对话' }));
    expect(load).toHaveBeenCalledOnce();
  });

  it('previews question and answer, supports focus/Escape, and jumps without resuming bottom-follow', () => {
    const view = render(<SessionTimeline {...props} />);
    const nav = screen.getByRole('navigation', { name: '对话导航' });
    const first = within(nav).getByRole('button', { name: '第 1 轮：第一次提问' });
    fireEvent.mouseEnter(first);
    expect(within(nav).getByText('第一轮回复')).toBeTruthy();
    fireEvent.keyDown(first, { key: 'Escape' });
    expect(within(nav).queryByText('第一轮回复')).toBeNull();
    fireEvent.focus(first);
    expect(within(nav).getByText('第一轮回复')).toBeTruthy();
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 2000 },
      clientHeight: { value: 400 }
    });
    scroll.scrollTop = 1000;
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect);
    const round = view.container.querySelector('[data-timeline-anchor="one"]')!;
    vi.spyOn(round, 'getBoundingClientRect').mockReturnValue({ top: -500 } as DOMRect);
    fireEvent.click(first);
    expect(scroll.scrollTop).toBe(384);
    expect(scroll.hasAttribute('data-following')).toBe(false);
    fireEvent.scroll(scroll);
    expect(scroll.hasAttribute('data-following')).toBe(false);
  });

  it('does not load or offer conversation favorites', () => {
    render(<SessionTimeline {...props} />);
    const nav = screen.getByRole('navigation', { name: '对话导航' });
    fireEvent.focus(within(nav).getByRole('button', { name: '第 1 轮：第一次提问' }));
    expect(screen.queryByRole('button', { name: '添加到收藏夹' })).toBeNull();
    expect(listSessionHighlights).not.toHaveBeenCalled();
  });

  it('includes inherited history, exposes older-history loading, and has no mark action for inherited messages', () => {
    const load = vi.fn(async () => {});
    render(
      <SessionTimeline
        {...props}
        state={fiveRounds}
        inheritedMessages={[
          { index: 0, role: 'input', text: '分支前的问题' },
          { index: 1, role: 'agent', text: '分支前的答案' }
        ]}
        hasOlder
        onLoadOlder={load}
      />
    );
    const nav = screen.getByRole('navigation', { name: '对话导航' });
    fireEvent.focus(within(nav).getByRole('button', { name: '第 1 轮：分支前的问题' }));
    expect(within(nav).getByText('分支前的答案')).toBeTruthy();
    expect(within(nav).queryByRole('button', { name: '添加到收藏夹' })).toBeNull();
    fireEvent.click(within(nav).getByRole('button', { name: '加载更早的对话' }));
    expect(load).toHaveBeenCalledOnce();
  });

  it('does not retain previews when switching sessions or show navigation in drafts', () => {
    const view = render(<SessionTimeline {...props} sessionKey="a" />);
    fireEvent.focus(screen.getByRole('button', { name: '第 1 轮：第一次提问' }));
    view.rerender(<SessionTimeline {...props} sessionKey="b" />);
    expect(screen.queryByRole('button', { name: '跳转到这轮对话' })).toBeNull();
    view.rerender(<SessionTimeline {...props} draft />);
    expect(screen.queryByRole('navigation', { name: '对话导航' })).toBeNull();
  });

  it('coalesces burst scroll and resize measurements to one pass per animation frame', () => {
    const frames: Array<{ id: number; callback: FrameRequestCallback }> = [];
    const cancelled: number[] = [];
    let nextFrameId = 1;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrameId++;
      frames.push({ id, callback });
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      cancelled.push(id);
    });
    const resizeCallbacks: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resizeCallbacks.push(callback);
        }
        observe() {}
        disconnect() {}
      }
    );
    try {
      const { unmount } = render(<SessionTimeline {...props} />);
      act(() => {
        while (frames.length > 0) frames.shift()?.callback(16);
      });
      const scroll = screen.getByLabelText('会话时间线');
      const rounds = scroll.querySelectorAll('.sess-round[data-timeline-anchor]');
      expect(rounds.length).toBeGreaterThan(2);
      // Satisfy SessionTimeline's synchronous scroll-anchor check on the first round so
      // spying on the second round isolates SessionNavigation's RAF-coalesced scan.
      vi.spyOn(rounds[0]!, 'getBoundingClientRect').mockReturnValue({
        top: 0,
        bottom: 100
      } as DOMRect);
      const getSecondRoundRect = vi
        .spyOn(rounds[1]!, 'getBoundingClientRect')
        .mockReturnValue({ top: 0, bottom: 200 } as DOMRect);
      getSecondRoundRect.mockClear();
      fireEvent.scroll(scroll);
      fireEvent.scroll(scroll);
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      expect(getSecondRoundRect).not.toHaveBeenCalled();
      expect(frames.length).toBeGreaterThanOrEqual(1);
      act(() => {
        while (frames.length > 0) frames.shift()?.callback(16);
      });
      expect(getSecondRoundRect).toHaveBeenCalledTimes(1);

      fireEvent.scroll(scroll);
      const pendingIds = frames.map((entry) => entry.id);
      expect(pendingIds.length).toBeGreaterThanOrEqual(1);
      unmount();
      expect(cancelled).toEqual(expect.arrayContaining(pendingIds));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
