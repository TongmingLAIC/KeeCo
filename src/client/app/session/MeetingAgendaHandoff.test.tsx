import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import AgendaHandoff from '../../../../packages/plugins/src/modules/meeting-agenda/client/handoff';
import {
  queueAgendaRecording,
  takeAgendaRecording
} from '../../../../packages/plugins/src/modules/meeting-agenda/client/recording-request';

const mocks = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api/client', () => ({
  apiGet: (path: string) =>
    path.endsWith('/capability') ? Promise.resolve({ meetingSession: true }) : mocks.get(path),
  apiCommand: mocks.command
}));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockReset();
  mocks.command.mockReset();
  mocks.get.mockResolvedValue({
    event: {
      id: 'event-id',
      title: '项目例会',
      joinUrl: 'https://meeting.tencent.com/s/example',
      status: 'scheduled'
    },
    nativeLaunch: true
  });
  mocks.command.mockResolvedValue({ launch: 'requested' });
});
const captured = vi.fn();
const meeting = () => ({
  start: vi.fn(async (options?: { beforeCapture?: () => Promise<void> }) => {
    await options?.beforeCapture?.();
    captured();
  }),
  audioSource: 'microphone' as const,
  setOpen: vi.fn(),
  recording: false,
  busy: false,
  startError: ''
});
it('starts the shared recorder only after native launch acknowledgement', async () => {
  const owner = meeting();
  captured.mockImplementation(() => expect(mocks.command).toHaveBeenCalledOnce());
  render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={owner}
      assertActive={() => {}}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '加入并开始录制' }));
  await waitFor(() => expect(captured).toHaveBeenCalledOnce());
  expect(mocks.command).toHaveBeenCalledWith('/api/v1/meeting-agenda', {
    action: 'launch-meeting',
    eventId: 'event-id',
    sessionId: 'session'
  });
  expect(screen.getByRole('status').textContent).toContain('尚未开始录制');
  expect(screen.getByText('仅录制麦克风，不含系统音频')).toBeTruthy();
});
it('does not start recording when native launch fails or the plugin has been unloaded', async () => {
  const owner = meeting();
  mocks.command.mockRejectedValue(new Error('宿主不可用'));
  const view = render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={owner}
      assertActive={() => {}}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '加入并开始录制' }));
  expect((await screen.findByRole('alert')).textContent).toContain('宿主不可用');
  expect(captured).not.toHaveBeenCalled();
  view.rerender(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={owner}
      assertActive={() => {
        throw new Error('插件已停用');
      }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '加入并开始录制' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('插件已停用'));
  expect(mocks.command).toHaveBeenCalledOnce();
  expect(captured).not.toHaveBeenCalled();
});

it('renders no handoff for an ordinary session and exposes real read failures with retry', async () => {
  mocks.get.mockRejectedValueOnce(new Error('无权查看此日程'));
  const view = render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={meeting()}
      assertActive={() => {}}
    />
  );
  expect((await screen.findByRole('alert')).textContent).toContain('无权查看此日程');
  mocks.get.mockResolvedValueOnce({ event: null, nativeLaunch: false });
  fireEvent.click(screen.getByRole('button', { name: /^重试$/ }));
  await waitFor(() => expect(view.container.textContent).toBe(''));
  expect(mocks.command).not.toHaveBeenCalled();
});

const pluginDown = new ApiError(503, '日程插件暂不可用，请在插件中心查看状态。', {
  error: { code: 'plugin_unavailable', message: '日程插件暂不可用，请在插件中心查看状态。' }
});

it('keeps agenda plugin availability out of a session with no agenda or meeting', async () => {
  mocks.get.mockRejectedValueOnce(pluginDown);
  const view = render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={meeting()}
      assertActive={() => {}}
    />
  );
  await waitFor(() => expect(mocks.get).toHaveBeenCalledOnce());
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.container.textContent).toBe('');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
});

it('does not put an unrelated agenda failure above an ordinary recording', async () => {
  mocks.get.mockRejectedValueOnce(new Error('日程插件暂不可用。'));
  render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={{ ...meeting(), record: { id: 'meeting' } as never, open: true }}
      assertActive={() => {}}
    />
  );
  await waitFor(() => expect(mocks.get).toHaveBeenCalledOnce());
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('reports agenda plugin availability when this session is already an agenda handoff', async () => {
  queueAgendaRecording('account', 'session', {
    eventId: 'event-id',
    audioSource: 'microphone',
    externalOpened: false
  });
  mocks.get.mockRejectedValueOnce(new Error('日程插件暂不可用，请在插件中心查看状态。'));
  render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={meeting()}
      assertActive={() => {}}
    />
  );
  expect((await screen.findByRole('alert')).textContent).toContain(
    '日程插件暂不可用，请在插件中心查看状态。'
  );
  takeAgendaRecording('account', 'session');
});

it('ignores a previous session lookup after switching sessions', async () => {
  let resolveOld!: (value: unknown) => void;
  mocks.get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      })
  );
  const view = render(
    <AgendaHandoff
      subjectId="account"
      sessionId="old"
      meeting={meeting()}
      assertActive={() => {}}
    />
  );
  await waitFor(() => expect(mocks.get).toHaveBeenCalledOnce());
  mocks.get.mockResolvedValueOnce({ event: null, nativeLaunch: false });
  view.rerender(
    <AgendaHandoff
      subjectId="account"
      sessionId="new"
      meeting={meeting()}
      assertActive={() => {}}
    />
  );
  await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
  await act(async () => {
    resolveOld({
      event: { id: 'old-event', title: '旧会议', joinUrl: 'https://meeting.tencent.com/s/example' },
      nativeLaunch: true
    });
  });
  await waitFor(() => expect(view.container.textContent).toBe(''));
  expect(screen.queryByText('旧会议')).toBeNull();
});

it('consumes an explicit recording request once and never restarts on remount', async () => {
  const { queueAgendaRecording } =
    await import('../../../../packages/plugins/src/modules/meeting-agenda/client/recording-request');
  const owner = meeting();
  queueAgendaRecording('account', 'session', {
    eventId: 'event-id',
    audioSource: 'microphone',
    externalOpened: false
  });
  const view = render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={owner}
      assertActive={() => {}}
    />
  );
  await waitFor(() => expect(owner.start).toHaveBeenCalledOnce());
  expect(mocks.get).toHaveBeenCalledOnce();
  expect(owner.setOpen).toHaveBeenCalledWith(true);
  expect(mocks.command).toHaveBeenCalledWith('/api/v1/meeting-agenda', {
    action: 'launch-meeting',
    eventId: 'event-id',
    sessionId: 'session'
  });
  view.unmount();
  render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={owner}
      assertActive={() => {}}
    />
  );
  await screen.findByRole('button', { name: '加入并开始录制' });
  expect(owner.start).toHaveBeenCalledOnce();
});

it('revalidates web meetings before recording without launching the invitation twice', async () => {
  const { queueAgendaRecording } =
    await import('../../../../packages/plugins/src/modules/meeting-agenda/client/recording-request');
  queueAgendaRecording('account', 'session', {
    eventId: 'event-id',
    audioSource: 'microphone',
    externalOpened: true
  });
  const owner = meeting();
  render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={owner}
      assertActive={() => {}}
    />
  );
  await waitFor(() => expect(owner.start).toHaveBeenCalledOnce());
  expect(mocks.command).toHaveBeenCalledWith('/api/v1/meeting-agenda', {
    action: 'join',
    eventId: 'event-id'
  });
});

it('disposes preauthorized audio when the authoritative event binding changed', async () => {
  const { queueAgendaRecording } =
    await import('../../../../packages/plugins/src/modules/meeting-agenda/client/recording-request');
  const dispose = vi.fn();
  queueAgendaRecording('account', 'session', {
    eventId: 'different-event',
    audioSource: 'system-and-microphone',
    externalOpened: false,
    audio: { dispose } as never
  });
  const owner = meeting();
  render(
    <AgendaHandoff
      subjectId="account"
      sessionId="session"
      meeting={owner}
      assertActive={() => {}}
    />
  );
  expect((await screen.findByRole('alert')).textContent).toContain('会议关联已变化');
  expect(dispose).toHaveBeenCalledOnce();
  expect(owner.start).not.toHaveBeenCalled();
});
