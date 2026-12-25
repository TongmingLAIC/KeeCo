import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { emptyMeetingDraft } from '@keeco/contracts';
import { UISurfaceProvider, UISurfaceRegistry } from '@keeco/shared/pluginUI';
import { useMeetingSessionContribution, type UnifiedMeeting } from '@keeco/plugins/meeting/client';
import { PluginWorkspaceSurface } from '@keeco/shared/pluginUI/workspace';
import * as api from '@keeco/shared/api';
import { ConfigProvider } from '@keeco/components/basic';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' } })
}));

function PluginHost({ children }: { children: ReactNode }) {
  const [{ root, registry }] = useState(() => {
    const root = new Context();
    return { root, registry: new UISurfaceRegistry(root) };
  });
  useEffect(() => {
    const source = {
      bundledPluginKey: 'keeco.meeting',
      moduleId: 'keeco.meeting',
      version: '0.1.0',
      generation: 'continuity'
    };
    const declarations = (['recording.controls', 'recording.workspace'] as const).map((name) =>
      root.slots.declare({ name, kind: 'keyed', scope: 'session-maybe' })
    );
    const controls = registry.registerSlot(
      root,
      source,
      { name: 'recording.controls', key: 'meeting' },
      async () =>
        (await import('../../../../packages/plugins/src/modules/meeting/client/surfaces'))
          .MeetingControls
    );
    const workspace = registry.registerSlot(
      root,
      source,
      { name: 'recording.workspace', key: 'meeting' },
      async () =>
        (await import('../../../../packages/plugins/src/modules/meeting/client/surfaces'))
          .MeetingRecordPane
    );
    const models = registry.registerSlot(
      root,
      source,
      { name: 'plugin.model', key: 'speech-transcription' },
      async () =>
        (await import('../../../../packages/plugins/src/modules/speech/client/SpeechModelSlot'))
          .SpeechModelSlot
    );
    return () => {
      controls();
      workspace();
      models();
      declarations.forEach((dispose) => dispose());
    };
  }, [root, registry]);
  return (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <UISurfaceProvider value={registry}>{children}</UISurfaceProvider>
    </ConfigProvider>
  );
}
function Fixture({
  meeting,
  full = false,
  scope = 'session'
}: {
  meeting: UnifiedMeeting;
  full?: boolean;
  scope?: string;
}) {
  const contribution = useMeetingSessionContribution(meeting, { scope });
  const workspace = (
    <PluginWorkspaceSurface
      tab={{
        key: 'meeting',
        kind: 'plugin',
        pluginKey: 'keeco.meeting',
        view: 'record',
        version: 1,
        title: '会议记录'
      }}
      contributions={contribution.workspace!}
    />
  );
  return (
    <>
      <section aria-label="输入区">{contribution.composer?.controls}</section>
      {meeting.open ? full ? <main>{workspace}</main> : <aside>{workspace}</aside> : null}
      {contribution.overlay}
    </>
  );
}
function meeting() {
  return {
    open: false,
    busy: false,
    recording: false,
    elapsed: 45000,
    speechModels: [{ modelId: 'default-asr', name: '默认转写', source: '模型服务' }],
    live: { scene: 'meeting', level: 'balanced' },
    models: [],
    gateSilence: true,
    recognizedAudio: null,
    followUp: vi.fn(),
    transcriptionModel: 'default-asr',
    unsavedTranscript: [],
    unsavedAudio: [],
    interim: '',
    start: vi.fn(),
    stop: vi.fn(),
    setOpen: vi.fn(),
    record: {
      ...emptyMeetingDraft(),
      id: 'meeting',
      sessionId: 'session',
      status: 'paused',
      createdAt: '2026-11-22T00:00:00Z',
      updatedAt: '2026-11-22T00:00:45Z',
      analysis: 'idle',
      finalized: true,
      sources: [{ position: 1, elapsedMs: 30000, text: '核对播放状态。' }],
      audioIds: ['first', 'second'],
      audioSegments: [
        {
          attachmentId: 'second',
          captureId: 'capture',
          sequence: 1,
          startMs: 20000,
          endMs: 45000,
          complete: true
        }
      ]
    }
  } as unknown as UnifiedMeeting;
}
beforeEach(() => {
  vi.spyOn(api, 'apiGet').mockResolvedValue({ access: 'unavailable' });
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
    this: HTMLMediaElement
  ) {
    this.dispatchEvent(new Event('pause'));
  });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
    this: HTMLMediaElement
  ) {
    this.dispatchEvent(new Event('play'));
  });
});
it('keeps one plugin surface, one settings entry and the same playing media through conversation, split, full and closed tabs', async () => {
  const m = meeting();
  const view = render(<Fixture meeting={m} />, { wrapper: PluginHost });
  fireEvent.click(await screen.findByRole('button', { name: '下一段录音' }));
  const audio = screen.getByLabelText<HTMLAudioElement>('会议录音回放 2');
  fireEvent.click(screen.getByRole('button', { name: '播放音频：会议录音回放 2' }));
  act(() => {
    audio.currentTime = 11;
    audio.playbackRate = 1.5;
    audio.volume = 0.4;
    audio.muted = true;
    audio.dispatchEvent(new Event('timeupdate'));
    audio.dispatchEvent(new Event('ratechange'));
    audio.dispatchEvent(new Event('volumechange'));
  });
  const pause = vi.mocked(HTMLMediaElement.prototype.pause);
  pause.mockClear();
  const pane = screen.getByRole('complementary', { name: '会议记录' });
  for (const [open, full] of [
    [true, false],
    [true, true],
    [false, false],
    [true, false]
  ]) {
    view.rerender(<Fixture meeting={{ ...m, open }} full={full} />);
    await waitFor(() => expect(screen.getByRole('complementary', { name: '会议记录' })).toBe(pane));
    expect(screen.getAllByRole('region', { name: '会议录音' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '友声设置' })).toHaveLength(1);
    expect(screen.getAllByRole('group', { name: '音频播放器：会议录音回放 2' })).toHaveLength(1);
    expect(screen.getByLabelText('会议录音回放 2')).toBe(audio);
    expect(audio.isConnected).toBe(true);
    expect(audio.currentTime).toBe(11);
    expect(audio.volume).toBe(0.4);
    expect(audio.muted).toBe(true);
    expect(screen.getByRole('button', { name: '播放速度：1.5 倍' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '暂停音频：会议录音回放 2' })).toBeTruthy();
  }
  expect(pause).not.toHaveBeenCalled();
  expect(m.start).not.toHaveBeenCalled();
  expect(m.stop).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: '原始转写' }));
  fireEvent.click(screen.getByRole('button', { name: '友声设置' }));
  view.rerender(<Fixture meeting={m} />);
  expect(await screen.findByRole('combobox', { name: '默认语音模型' })).toBeTruthy();
  expect(screen.queryByText('默认语音模型设置')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  view.rerender(<Fixture meeting={{ ...m, open: true }} />);
  expect(screen.getByRole('tab', { name: '原始转写' }).getAttribute('aria-selected')).toBe('true');
  view.unmount();
  expect(pause).toHaveBeenCalled();
  expect(audio.isConnected).toBe(false);
});
it('preserves pending finish across views, routes actions once and keeps capture and playback mutually exclusive', async () => {
  const m = meeting();
  const view = render(<Fixture meeting={m} />, { wrapper: PluginHost });
  fireEvent.click(await screen.findByRole('button', { name: '音量' }));
  expect(await screen.findByRole('slider', { name: '音量' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '继续录音' }));
  expect(m.start).toHaveBeenCalledOnce();
  view.rerender(<Fixture meeting={{ ...m, open: true, starting: true, busy: true }} />);
  await waitFor(() => expect(screen.queryByRole('slider', { name: '音量' })).toBeNull());
  expect(
    screen.getByRole('button', { name: '播放音频：会议录音回放 1' }).closest('[inert]')
  ).not.toBeNull();
  view.rerender(<Fixture meeting={{ ...m, open: true, recording: true }} />);
  fireEvent.click(await screen.findByRole('button', { name: '暂停' }));
  expect(m.stop).toHaveBeenCalledExactlyOnceWith('paused');
  expect(
    screen.getByRole('button', { name: '播放音频：会议录音回放 1' }).closest('[inert]')
  ).not.toBeNull();
  view.rerender(<Fixture meeting={m} />);
  fireEvent.click(screen.getByRole('button', { name: '结束会议' }));
  view.rerender(<Fixture meeting={{ ...m, open: true }} full />);
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(m.stop).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '结束会议' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '结束会议' }));
  expect(m.stop).toHaveBeenLastCalledWith('ended');
  expect(m.stop).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  view.rerender(<Fixture meeting={{ ...m, record: { ...m.record!, status: 'ended' } }} />);
  expect(screen.getByText('会议已结束')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '结束会议' })).toBeNull();
});
