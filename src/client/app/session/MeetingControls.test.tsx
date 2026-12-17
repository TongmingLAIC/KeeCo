import { RecordingTestHost } from '../../../../packages/plugins/src/modules/speech/client/RecordingTestHost';
import type { ReactNode } from 'react';
const render = (node: ReactNode) => renderView(node, { wrapper: RecordingTestHost });
import { fireEvent, render as renderView, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MeetingControls } from '../../../../packages/plugins/src/modules/meeting/client/surfaces';
import type { UnifiedMeeting } from '@keeco/plugins/meeting/client';
import { emptyMeetingDraft } from '@keeco/contracts';

function meeting(overrides: Partial<UnifiedMeeting> = {}): UnifiedMeeting {
  return {
    live: { scene: 'meeting', level: 'balanced' },
    models: [],
    followUp: vi.fn(),
    gateSilence: true,
    recognizedAudio: null,
    open: true,
    record: null,
    recording: false,
    busy: false,
    elapsed: 0,
    transcriptionModel: '',
    speechModels: [
      { modelId: 'speech-one', name: '实时语音识别', source: '团队语音服务' },
      { modelId: 'speech-two', name: '快速转写', source: '个人模型' }
    ],
    speechModelsError: '',
    unsavedTranscript: [],
    unsavedAudio: [],
    error: '',
    setTranscriptionModel: vi.fn(),
    refreshSpeechModels: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    setOpen: vi.fn(),
    ...overrides
  } as unknown as UnifiedMeeting;
}

it('searches transcription models by source and selects with the keyboard', async () => {
  const m = meeting();
  render(<MeetingControls meeting={m} />);
  fireEvent.click(await screen.findByRole('button', { name: '友声设置' }));
  const input = await screen.findByRole('combobox', { name: '默认语音模型' });
  fireEvent.mouseDown(input);
  fireEvent.change(input, { target: { value: '团队' } });
  await screen.findByText('实时语音识别 · 团队语音服务');
  expect(screen.queryByText('快速转写')).toBeNull();
  fireEvent.keyDown(input, { key: 'ArrowDown', keyCode: 40 });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
  await waitFor(() => expect(m.setTranscriptionModel).toHaveBeenCalledWith('speech-one'));
});

it('refreshes the catalog inside the picker and preserves an unavailable selection', async () => {
  const m = meeting({ transcriptionModel: 'unavailable' });
  render(<MeetingControls meeting={m} />);
  fireEvent.click(await screen.findByRole('button', { name: '友声设置' }));
  expect(await screen.findByText('所选模型暂不可用')).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '默认语音模型' }));
  fireEvent.click(await screen.findByRole('button', { name: '刷新转写模型' }));
  expect(m.refreshSpeechModels).toHaveBeenCalledOnce();
  expect(m.setTranscriptionModel).not.toHaveBeenCalled();
});

it('locks model changes while recording and keeps pause available', async () => {
  const m = meeting({ recording: true });
  render(<MeetingControls meeting={m} />);
  fireEvent.click(await screen.findByRole('button', { name: '友声设置' }));
  expect(
    ((await screen.findByRole('combobox', { name: '默认语音模型' })) as HTMLInputElement).disabled
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByRole('button', { name: '暂停' }));
  expect(m.stop).toHaveBeenCalledWith('paused');
});

it('keeps save recovery available and blocks recording while the last finish is unconfirmed', async () => {
  const m = meeting({ pendingState: true, error: 'state offline', retry: vi.fn() });
  render(<MeetingControls meeting={m} />);
  expect(
    ((await screen.findByRole('button', { name: '开始录音并整理' })) as HTMLButtonElement).disabled
  ).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '重试保存' }));
  expect(m.retry).toHaveBeenCalledOnce();
  expect(m.start).not.toHaveBeenCalled();
});

it('does not offer a misleading save retry after a speech failure when all captured audio is saved', async () => {
  const m = meeting({ error: '语音识别上游错误。', retry: vi.fn() });
  render(<MeetingControls meeting={m} />);
  expect((await screen.findByRole('alert')).textContent).toContain('语音识别上游错误。');
  expect(screen.queryByRole('button', { name: '重试保存' })).toBeNull();
  expect(
    (screen.getByRole('button', { name: '开始录音并整理' }) as HTMLButtonElement).disabled
  ).toBe(false);
});

it('offers an in-session repair for missing speech configuration and a distinct start retry', async () => {
  const m = meeting({ startError: '连接失败' });
  render(<MeetingControls meeting={m} />);
  await screen.findByText('请先选择默认语音模型');
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }));
  await screen.findByRole('combobox', { name: '默认语音模型' });
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByRole('button', { name: '重试录音' }));
  expect(m.start).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', { name: '重试保存' })).toBeNull();
});

it('keeps the configuration action disabled during capture and does not require personal credentials for a catalog model', async () => {
  const m = meeting({
    recording: true,
    transcriptionModel: 'speech-one'
  });
  render(<MeetingControls meeting={m} />);
  fireEvent.click(await screen.findByRole('button', { name: '友声设置' }));
  expect(
    ((await screen.findByRole('combobox', { name: '默认语音模型' })) as HTMLInputElement).disabled
  ).toBe(true);
  expect(screen.queryByRole('button', { name: '会议语音设置' })).toBeNull();
  expect(screen.queryByText('默认语音模型设置')).toBeNull();
  expect(screen.queryByText('尚未配置个人语音服务')).toBeNull();
});

it('keeps follow-up opt-in tied to saved state and exposes an actionable submission retry', async () => {
  const setResearch = vi.fn();
  const record = {
    ...emptyMeetingDraft(),
    id: 'meeting',
    status: 'ended',
    research: { enabled: false, epoch: 0 }
  } as UnifiedMeeting['record'];
  const m = meeting({ record, setResearch, researchBusy: false });
  const view = render(<MeetingControls meeting={m} />);
  fireEvent.click(await screen.findByRole('button', { name: '友声设置' }));
  const toggle = await screen.findByRole('switch', { name: '会后跟进' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  expect(setResearch).toHaveBeenCalledWith(true);
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  view.rerender(<MeetingControls meeting={{ ...m, researchBusy: true }} />);
  expect((screen.getByRole('switch', { name: '会后跟进' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  view.rerender(
    <MeetingControls
      meeting={{
        ...m,
        record: { ...record!, research: { enabled: true, epoch: 1, error: '提交失败' } }
      }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(screen.getByRole('button', { name: '重试跟进' }));
  expect(setResearch).toHaveBeenCalledTimes(2);
});

it('allows an explicit resume of a stale recording and microphone-only retry after system audio denial', async () => {
  const m = meeting({
    record: { status: 'recording' } as UnifiedMeeting['record'],
    startError: '无法采集系统声音，请检查系统音频录制权限后重试',
    audioSource: 'system-and-microphone'
  });
  render(<MeetingControls meeting={m} />);
  fireEvent.click(await screen.findByRole('button', { name: '重试录音' }));
  expect(m.start).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '仅录麦克风' }));
  expect(m.start).toHaveBeenLastCalledWith({ audioSource: 'microphone' });
});

it('lets the user cancel unanswered audio permission without starting or ending a meeting', async () => {
  const m = meeting({
    busy: true,
    starting: true,
    awaitingAudioPermission: true,
    cancelAudioRequest: vi.fn()
  });
  render(<MeetingControls meeting={m} />);
  fireEvent.click(await screen.findByRole('button', { name: '取消启动' }));
  expect(m.cancelAudioRequest).toHaveBeenCalledOnce();
  expect(m.start).not.toHaveBeenCalled();
  expect(m.stop).not.toHaveBeenCalled();
});

it('shows saving as progress and offers recovery only when pending audio remains afterward', async () => {
  const m = meeting({ busy: true, audioPending: 1, retry: vi.fn() });
  const view = render(<MeetingControls meeting={m} />);
  expect(await screen.findByText('正在保存录音…')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '恢复保存' })).toBeNull();
  view.rerender(<MeetingControls meeting={{ ...m, busy: false }} />);
  expect(await screen.findByText('1 段录音待恢复保存')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '恢复保存' }));
  expect(m.retry).toHaveBeenCalledOnce();
});

it('only confirms a saved recording after all segments have been saved', async () => {
  const record = {
    ...emptyMeetingDraft(),
    id: 'meeting',
    status: 'ended',
    audioSegments: [
      {
        attachmentId: 'recording',
        captureId: 'capture',
        sequence: 1,
        startMs: 0,
        endMs: 1500,
        complete: true
      }
    ]
  } as UnifiedMeeting['record'];
  const m = meeting({ record, audioPending: 1 });
  const view = render(<MeetingControls meeting={m} />);
  expect(await screen.findByText('录音尚未保存')).toBeTruthy();
  expect(screen.queryByText('录音已保存')).toBeNull();
  view.rerender(<MeetingControls meeting={{ ...m, audioPending: 0 }} />);
  expect(await screen.findByText('录音已保存')).toBeTruthy();
  const status = screen.getByText('会议已结束').closest('[role="status"]');
  expect(status?.contains(screen.getByText('录音已保存'))).toBe(true);
});
