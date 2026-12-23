import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BrowserActivityIndicator,
  BrowserActivityProvider,
  BrowserActivityRow,
  notifyBrowserPagesChanged,
  useBrowserActivityLocations
} from './BrowserActivityIndicator';
import { interactionsApi } from '@keeco/shared/api/interactions';
import { useBrowserActivityNavigation } from './useBrowserActivityNavigation';
import type { BrowserBackgroundActivity } from '@keeco/contracts/interaction';

const detail = vi.hoisted(() => vi.fn());

const resource = {
  resourceId: 'browser-one',
  sessionIds: ['session-one'],
  pages: [
    {
      targetRef: 'page:one',
      target: { observationId: 'page-one', targetRef: 'page:one', revision: 1 },
      title: 'Video page',
      url: 'https://example.test/watch',
      media: { video: true, audio: false }
    }
  ]
};
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  detail.mockResolvedValue({
    session: { id: 'session-one', title: 'My chat', projectId: 'project-one' }
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  detail.mockReset();
});

async function signalPages() {
  await act(async () => notifyBrowserPagesChanged());
}

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  fireEvent(document, new Event('visibilitychange'));
}

it('does not poll before a signal and defers hidden launches until visible', async () => {
  const activity = vi
    .spyOn(interactionsApi, 'browserActivity')
    .mockResolvedValue({ resources: [] });
  render(
    <BrowserActivityProvider enabled getSessionDetail={detail}>
      <BrowserActivityIndicator />
    </BrowserActivityProvider>
  );
  setHidden(true);
  setHidden(false);
  await tick(60_000);
  expect(activity).not.toHaveBeenCalled();
  setHidden(true);
  await signalPages();
  await signalPages();
  expect(activity).not.toHaveBeenCalled();
  setHidden(false);
  await tick(0);
  expect(activity).toHaveBeenCalledTimes(1);
});

it('shows only a small locator beside its session and project, and clears it after playback stops', async () => {
  const activity = vi
    .spyOn(interactionsApi, 'browserActivity')
    .mockResolvedValue({ resources: [resource] });
  const view = render(
    <MemoryRouter>
      <BrowserActivityProvider enabled getSessionDetail={detail}>
        <div data-testid="session">
          <BrowserActivityRow sessionId="session-one">
            <a href="/session/session-one">My chat</a>
          </BrowserActivityRow>
        </div>
        <div data-testid="project">
          <BrowserActivityIndicator projectIds={['project-one']} />
        </div>
        <div data-testid="unrelated">
          <BrowserActivityIndicator projectIds={['other']} />
        </div>
      </BrowserActivityProvider>
    </MemoryRouter>
  );
  await signalPages();
  const link = within(view.getByTestId('session')).getByRole('link', { name: /视频播放中/ });
  expect(link.textContent).toBe('');
  expect(link.getAttribute('href')).toBe(
    '/session/session-one?browserResource=browser-one&browserPage=page-one'
  );
  expect(link.closest('a a')).toBeNull();
  expect(
    within(view.getByTestId('project')).getByRole('link', { name: /视频播放中/ })
  ).toBeTruthy();
  expect(view.getByTestId('unrelated').textContent).toBe('');
  expect(activity).toHaveBeenCalledTimes(1);
  activity.mockResolvedValue({ resources: [] });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(screen.queryByRole('link', { name: /视频播放中/ })).toBeNull();
  expect(screen.getByRole('link', { name: 'My chat' })).toBeTruthy();
});

it('retains a locator for an unsent conversation and removes revoked session sources', async () => {
  vi.spyOn(interactionsApi, 'browserActivity').mockResolvedValue({
    resources: [resource, { ...resource, resourceId: 'draft', sessionIds: [] }]
  });
  detail.mockRejectedValue(new Error('denied'));
  render(
    <MemoryRouter>
      <BrowserActivityProvider enabled getSessionDetail={detail}>
        <BrowserActivityIndicator />
      </BrowserActivityProvider>
    </MemoryRouter>
  );
  await signalPages();
  expect(screen.getByRole('link', { name: /未发送的会话/ }).getAttribute('href')).toContain(
    '/session?browserResource=draft'
  );
  expect(screen.queryByRole('link', { name: /My chat/ })).toBeNull();
});

it('lets the user choose the exact page when multiple background pages belong to one session', async () => {
  vi.spyOn(interactionsApi, 'browserActivity').mockResolvedValue({
    resources: [
      {
        ...resource,
        pages: [
          ...resource.pages,
          {
            ...resource.pages[0],
            targetRef: 'page:two',
            target: { observationId: 'page-two', targetRef: 'page:two', revision: 2 },
            title: 'Second video',
            url: 'https://example.test/second'
          }
        ]
      }
    ]
  });
  render(
    <MemoryRouter>
      <BrowserActivityProvider enabled getSessionDetail={detail}>
        <BrowserActivityIndicator sessionId="session-one" />
      </BrowserActivityProvider>
    </MemoryRouter>
  );
  await signalPages();
  const trigger = screen.getByRole('button', { name: '后台网页（2）' });
  expect(trigger.textContent).toBe('');
  fireEvent.click(trigger);
  expect(screen.getByRole('link', { name: /Video page/ }).getAttribute('href')).toContain(
    'browserPage=page-one'
  );
  const second = screen.getByRole('link', { name: /Second video/ });
  expect(second.getAttribute('href')).toContain('browserPage=page-two');
  fireEvent.click(second);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});

it('opens only a resource authorized for the requested session and does not acquire control', async () => {
  const list = vi.spyOn(interactionsApi, 'listResources').mockResolvedValue({
    resources: [
      {
        resourceId: 'browser-one',
        kind: 'browser',
        status: 'ready',
        fence: 0,
        createdAt: '',
        updatedAt: ''
      }
    ]
  });
  const takeover = vi.spyOn(interactionsApi, 'takeover');
  const open = vi.fn(),
    onError = vi.fn();
  function Jump() {
    useBrowserActivityNavigation({
      sessionId: 'session-one',
      enabled: true,
      visit: 'visit-one',
      search: '?browserResource=browser-one',
      open,
      onError
    });
    return null;
  }
  render(<Jump />);
  await act(async () => {});
  expect(list).toHaveBeenCalledWith('browser', 'session-one', expect.any(AbortSignal));
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'interaction-resource', resourceId: 'browser-one' })
  );
  expect(takeover).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it('stops after sustained inactivity and resumes fast polling on a new signal', async () => {
  const activity = vi
    .spyOn(interactionsApi, 'browserActivity')
    .mockResolvedValue({ resources: [] });
  render(
    <MemoryRouter>
      <BrowserActivityProvider enabled getSessionDetail={detail}>
        <BrowserActivityIndicator />
      </BrowserActivityProvider>
    </MemoryRouter>
  );
  await signalPages();
  await tick(2_000);
  expect(activity).toHaveBeenCalledTimes(2);
  await tick(5_000);
  expect(activity).toHaveBeenCalledTimes(3);
  await tick(15_000);
  expect(activity).toHaveBeenCalledTimes(4);
  setHidden(true);
  setHidden(false);
  await tick(120_000);
  expect(activity).toHaveBeenCalledTimes(4);
  activity.mockResolvedValue({ resources: [resource] });
  await signalPages();
  expect(screen.getByRole('link', { name: /视频播放中/ })).toBeTruthy();
  await tick(2_000);
  expect(activity).toHaveBeenCalledTimes(6);
});

it('aborts hidden reads and discards stale resources before fetching their session details', async () => {
  let release!: (data: { resources: BrowserBackgroundActivity[] }) => void;
  const activity = vi
    .spyOn(interactionsApi, 'browserActivity')
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    )
    .mockResolvedValue({ resources: [] });
  render(
    <BrowserActivityProvider enabled getSessionDetail={detail}>
      <BrowserActivityIndicator />
    </BrowserActivityProvider>
  );
  await signalPages();
  setHidden(true);
  expect(activity.mock.calls[0][0]?.aborted).toBe(true);
  await tick(30_000);
  setHidden(false);
  expect(activity).toHaveBeenCalledTimes(1);
  await act(async () => release({ resources: [resource] }));
  expect(detail).not.toHaveBeenCalled();
  expect(activity).toHaveBeenCalledTimes(2);
});

it('follows up at once when a launch lands during an in-flight poll', async () => {
  let release: (value: { resources: BrowserBackgroundActivity[] }) => void = () => {};
  const activity = vi.spyOn(interactionsApi, 'browserActivity').mockImplementation(
    () =>
      new Promise<{ resources: BrowserBackgroundActivity[] }>((resolve) => {
        release = resolve;
      })
  );
  render(
    <MemoryRouter>
      <BrowserActivityProvider enabled getSessionDetail={detail}>
        <BrowserActivityIndicator />
      </BrowserActivityProvider>
    </MemoryRouter>
  );
  await signalPages();
  // The signal lands while the first poll is still awaiting its response.
  await act(async () => {
    notifyBrowserPagesChanged();
  });
  await act(async () => {
    release({ resources: [] });
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(activity).toHaveBeenCalledTimes(2);
});

it('stops retrying failed activity reads until a new launch', async () => {
  const activity = vi
    .spyOn(interactionsApi, 'browserActivity')
    .mockRejectedValue(new Error('down'));
  render(
    <BrowserActivityProvider enabled getSessionDetail={detail}>
      <BrowserActivityIndicator />
    </BrowserActivityProvider>
  );
  await signalPages();
  await tick(120_000);
  expect(activity).toHaveBeenCalledTimes(4);
  await signalPages();
  expect(activity).toHaveBeenCalledTimes(5);
});

it('does not publish unchanged poll results to context consumers', async () => {
  const activity = vi
    .spyOn(interactionsApi, 'browserActivity')
    .mockResolvedValue({ resources: [resource] });
  let renders = 0;
  function Probe() {
    useBrowserActivityLocations();
    renders += 1;
    return null;
  }
  render(
    <MemoryRouter>
      <BrowserActivityProvider enabled getSessionDetail={detail}>
        <Probe />
        <BrowserActivityIndicator />
      </BrowserActivityProvider>
    </MemoryRouter>
  );
  await signalPages();
  const settled = renders;
  expect(settled).toBeGreaterThan(0);
  // Two polls returning the identical resource must not reach consumers again.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(renders).toBe(settled);
  // A real change publishes immediately.
  activity.mockResolvedValue({
    resources: [resource, { ...resource, resourceId: 'browser-two', sessionIds: [] }]
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(renders).toBe(settled + 1);
});
