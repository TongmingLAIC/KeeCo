import type { ReactElement } from 'react';
import { ConfigProvider } from 'antd';
import {
  act,
  within,
  fireEvent,
  render as renderUI,
  screen,
  waitFor
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OpenMeetingButton } from '../../../../packages/plugins/src/modules/meeting-agenda/client/open-meeting';

const render = (ui: ReactElement) =>
  renderUI(ui, {
    wrapper: ({ children }) => (
      <ConfigProvider theme={{ token: { motion: false } }}>{children}</ConfigProvider>
    )
  });
const command = vi.hoisted(() => vi.fn());
const media = vi.hoisted(() => ({ acquire: vi.fn(), host: vi.fn() }));
vi.mock('@keeco/plugins/speech/client/audio-source', () => ({
  acquireMeetingAudio: media.acquire
}));
vi.mock('@keeco/shared/host/hostBridge', () => ({ readHostBridge: media.host }));
async function chooseOpen() {
  if (!screen.queryByRole('dialog'))
    fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
  fireEvent.click(screen.getByRole('button', { name: '仅打开会议' }));
}
vi.mock('@keeco/shared/api/client', () => ({
  apiCommand: command,
  apiGet: vi.fn(async () => ({ todos: [] }))
}));
const url = 'https://meeting.tencent.com/s/example';
let popup: {
  closed: boolean;
  opener: unknown;
  close: ReturnType<typeof vi.fn>;
  location: { replace: ReturnType<typeof vi.fn> };
};
beforeEach(() => {
  media.host.mockReset().mockReturnValue(null);
  media.acquire.mockReset();
  command.mockReset().mockResolvedValue({ event: { joinUrl: url } });
  popup = { closed: false, opener: {}, close: vi.fn(), location: { replace: vi.fn() } };
  vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
});
afterEach(() => vi.restoreAllMocks());
it.each(['client', 'web'] as const)(
  'uses the trusted host without opening a browser tab and reports %s acknowledgements',
  async (target) => {
    command.mockResolvedValue({
      event: { joinUrl: url },
      launch: { requested: true, target }
    });
    render(
      <OpenMeetingButton
        eventId="owned-event"
        nativeLaunch
        disabled={false}
        assertActive={() => {}}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
    expect(command).not.toHaveBeenCalled();
    await chooseOpen();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.open).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledOnce();
  }
);

it('validates the current event before opening its official link without preparing a session or recording', async () => {
  const view = render(
    <OpenMeetingButton eventId="owned-event" disabled={false} assertActive={() => {}} />
  );
  await chooseOpen();
  expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
  expect(popup.opener).toBeNull();
  await waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith(url));
  expect(command.mock.calls).toEqual([
    ['/api/v1/meeting-agenda', { action: 'open-meeting', eventId: 'owned-event' }]
  ]);
  view.unmount();
  expect(popup.close).not.toHaveBeenCalled();
});

it('closes the reserved window and keeps a retryable error when a stale or revoked event is rejected', async () => {
  command.mockRejectedValue(new Error('来源已停用'));
  render(<OpenMeetingButton eventId="owned-event" disabled={false} assertActive={() => {}} />);
  await chooseOpen();
  expect((await screen.findByRole('alert')).textContent).toBe('来源已停用');
  expect(popup.close).toHaveBeenCalledOnce();
  expect(popup.location.replace).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '仅打开会议' }).className).not.toContain(
      'ant-btn-loading'
    )
  );
  command.mockResolvedValue({ event: { joinUrl: url } });
  await chooseOpen();
  await waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith(url));
});

it('does not launch twice or navigate after the agenda is unmounted', async () => {
  let finish!: (value: unknown) => void;
  command.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const view = render(
    <OpenMeetingButton eventId="owned-event" disabled={false} assertActive={() => {}} />
  );
  fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
  const button = screen.getByRole('button', { name: '仅打开会议' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(command).toHaveBeenCalledOnce();
  view.unmount();
  await act(async () => finish({ event: { joinUrl: url } }));
  expect(popup.close).toHaveBeenCalledOnce();
  expect(popup.location.replace).not.toHaveBeenCalled();
});

it('offers the validated link when popups are blocked, and hides it when the event becomes unavailable', async () => {
  vi.mocked(window.open).mockReturnValue(null);
  const view = render(
    <OpenMeetingButton eventId="owned-event" disabled={false} assertActive={() => {}} />
  );
  await chooseOpen();
  expect((await screen.findByRole('link', { name: '打开会议网页' })).getAttribute('href')).toBe(
    url
  );
  view.rerender(<OpenMeetingButton eventId="owned-event" disabled assertActive={() => {}} />);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getByRole('button', { name: '仅打开会议' }).hasAttribute('disabled')).toBe(true);
});

it('rejects untrusted schemes and rechecks plugin availability after validation', async () => {
  command.mockResolvedValue({ event: { joinUrl: 'file:///tmp/untrusted' } });
  const assertActive = vi.fn();
  render(<OpenMeetingButton eventId="owned-event" disabled={false} assertActive={assertActive} />);
  await chooseOpen();
  await screen.findByRole('alert');
  expect(popup.location.replace).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '仅打开会议' }).className).not.toContain(
      'ant-btn-loading'
    )
  );
  command.mockResolvedValue({ event: { joinUrl: url } });
  assertActive
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw new Error('插件已停用');
    });
  await chooseOpen();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('插件已停用'));
  expect(popup.location.replace).not.toHaveBeenCalled();
});

it('prepares a single authoritative meeting session for recording without launching early', async () => {
  const record = vi.fn();
  command.mockResolvedValue({ sessionId: 'session', event: { id: 'canonical-event' } });
  render(
    <OpenMeetingButton
      eventId="event"
      title="例会"
      nativeLaunch
      disabled={false}
      assertActive={() => {}}
      onRecord={record}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
  expect(command).not.toHaveBeenCalled();
  const button = await screen.findByRole('button', { name: '打开会议并开启会议记录' });
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() =>
    expect(record).toHaveBeenCalledWith('session', {
      eventId: 'canonical-event',
      audioSource: 'microphone',
      audio: undefined,
      externalOpened: false
    })
  );
  expect(command.mock.calls).toEqual([
    ['/api/v1/meeting-agenda', { action: 'prepare-meeting', eventId: 'event' }]
  ]);
  expect(window.open).not.toHaveBeenCalled();
});
it('keeps recording preparation failures retryable in the dialog', async () => {
  const record = vi.fn();
  command.mockRejectedValueOnce(new Error('无权访问会议'));
  render(
    <OpenMeetingButton
      eventId="event"
      nativeLaunch
      disabled={false}
      assertActive={() => {}}
      onRecord={record}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '打开会议并开启会议记录' }));
  expect((await screen.findByRole('alert')).textContent).toBe('无权访问会议');
  expect(record).not.toHaveBeenCalled();
  command.mockResolvedValue({ sessionId: 'session', event: { id: 'event' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '打开会议并开启会议记录' }));
  await waitFor(() => expect(record).toHaveBeenCalledOnce());
});
it('opens the validated web invitation and hands off microphone recording in web clients', async () => {
  const record = vi.fn();
  command
    .mockResolvedValueOnce({ event: { joinUrl: url } })
    .mockResolvedValueOnce({ sessionId: 'session', event: { id: 'event' } });
  render(
    <OpenMeetingButton eventId="event" disabled={false} assertActive={() => {}} onRecord={record} />
  );
  fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
  fireEvent.click(screen.getByRole('button', { name: '打开会议并开启会议记录' }));
  await waitFor(() =>
    expect(record).toHaveBeenCalledWith(
      'session',
      expect.objectContaining({ externalOpened: true })
    )
  );
  expect(popup.location.replace).toHaveBeenCalledWith(url);
});

it('uses live system audio availability while the dialog is open and ignores a stale snapshot', async () => {
  const status = (enabled: boolean) => ({ capabilities: { systemAudioCapture: enabled } });
  let notify!: (value: ReturnType<typeof status>) => void;
  let snapshot!: (value: ReturnType<typeof status>) => void;
  const pending = new Promise((resolve) => {
    snapshot = resolve;
  });
  const unsubscribe = vi.fn();
  media.host.mockReturnValue({
    getStatus: () => pending,
    onStatus(listener: typeof notify) {
      notify = listener;
      return unsubscribe;
    }
  });
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn() } });
  try {
    const view = render(
      <OpenMeetingButton
        eventId="event"
        disabled={false}
        assertActive={() => {}}
        onRecord={vi.fn()}
        dialogOnly
      />
    );
    await act(async () => {
      notify(status(false));
      snapshot(status(true));
    });
    expect(screen.getByText('仅记录麦克风，不含系统音频')).toBeTruthy();
    act(() => notify(status(true)));
    expect(screen.getByText('记录系统声音和麦克风')).toBeTruthy();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('acquires system audio in the click before preparation and releases it if preparation fails', async () => {
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn() } });
  media.host.mockReturnValue({
    onStatus: () => () => {},
    getStatus: async () => ({ capabilities: { systemAudioCapture: true } })
  });
  const dispose = vi.fn();
  media.acquire.mockImplementation(async () => {
    expect(command).not.toHaveBeenCalled();
    return { dispose };
  });
  command.mockRejectedValue(new Error('会议已取消'));
  try {
    render(
      <OpenMeetingButton
        eventId="event"
        nativeLaunch
        disabled={false}
        assertActive={() => {}}
        onRecord={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
    await screen.findByText('记录系统声音和麦克风');
    fireEvent.click(screen.getByRole('button', { name: '打开会议并开启会议记录' }));
    expect(media.acquire).toHaveBeenCalledOnce();
    expect((await screen.findByRole('alert')).textContent).toBe('会议已取消');
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('transfers audio ownership before navigation unmounts the dialog', async () => {
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: vi.fn() } });
  media.host.mockReturnValue({
    onStatus: () => () => {},
    getStatus: async () => ({ capabilities: { systemAudioCapture: true } })
  });
  const dispose = vi.fn();
  let signal: AbortSignal | undefined;
  media.acquire.mockImplementation(async (value: AbortSignal) => {
    signal = value;
    return { dispose };
  });
  command.mockResolvedValue({ sessionId: 'session', event: { id: 'event' } });
  try {
    const record = vi.fn(() => view.unmount());
    const view = render(
      <OpenMeetingButton
        eventId="event"
        nativeLaunch
        disabled={false}
        assertActive={() => {}}
        onRecord={record}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开会议' }));
    await screen.findByText('记录系统声音和麦克风');
    fireEvent.click(screen.getByRole('button', { name: '打开会议并开启会议记录' }));
    await waitFor(() => expect(record).toHaveBeenCalledOnce());
    expect(signal?.aborted).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('replaces a localized invalid-request message with the retryable open error', async () => {
  command.mockRejectedValue(new Error('请求内容无效，请检查后重试。'));
  render(<OpenMeetingButton eventId="owned-event" disabled={false} assertActive={() => {}} />);
  await chooseOpen();
  expect((await screen.findByRole('alert')).textContent).toBe('无法打开会议，请刷新日程后重试。');
  expect(popup.close).toHaveBeenCalledOnce();
});
