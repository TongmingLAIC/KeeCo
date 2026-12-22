import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { emptyMeetingDraft } from '@keeco/contracts';
import {
  MeetingRecordPane,
  MeetingControls
} from '../../../../packages/plugins/src/modules/meeting/client/surfaces';
import type { UnifiedMeeting } from '@keeco/plugins/meeting/client';
import { meetingMarkdown } from '../../../../packages/plugins/src/modules/meeting/client/markdown';
import { nearbyMeetingAudio } from '../../../../packages/plugins/src/modules/meeting/client/audioEvidence';
import * as api from '@keeco/shared/api';

beforeEach(() => {
  vi.spyOn(api, 'apiGet').mockResolvedValue({ todos: [] });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

function meeting(): UnifiedMeeting {
  return {
    elapsed: 5000,
    speechModels: [],
    live: { scene: 'meeting', level: 'balanced' },
    models: [],
    followUp: vi.fn(),
    gateSilence: true,
    recognizedAudio: null,
    unsavedTranscript: [],
    unsavedAudio: [],
    interim: '',
    model: { current: 'model' },
    analyze: vi.fn(),
    setOpen: vi.fn(),
    record: {
      ...emptyMeetingDraft(),
      id: 'meeting',
      sessionId: 'session',
      status: 'ended',
      createdAt: '2026-10-22T00:00:00Z',
      updatedAt: '2026-10-22T00:00:05Z',
      analysis: 'idle',
      error: '',
      audioIds: [],
      feedback: [],
      processedThrough: 2,
      revision: 1,
      sources: [
        { position: 1, elapsedMs: 1000, text: '需要离线回放。配置失败的原因还不知道。' },
        { position: 2, elapsedMs: 5000, text: '小林先调查配置失败，下次会前给结论。' }
      ],
      digest: {
        notes: [],
        overview: [],
        decisions: [],
        requirements: [{ text: '支持离线回放', sources: [1] }],
        issues: [{ text: '语音配置失败，原因待查', sources: [1] }],
        risks: [],
        actions: [{ text: '调查配置失败', owner: '小林', due: '下次会前', sources: [2] }],
        questions: [{ text: '离线支持哪些格式？', sources: [1] }]
      }
    }
  } as unknown as UnifiedMeeting;
}

it('separates meeting elements and keeps citation navigation usable', async () => {
  Element.prototype.scrollIntoView = vi.fn();
  render(<MeetingRecordPane meeting={meeting()} embedded />);
  expect(await screen.findByRole('heading', { name: /^需求/ })).toBeTruthy();
  expect(screen.getByRole('heading', { name: /^问题/ })).toBeTruthy();
  const actions = screen.getByRole('heading', { name: /^下一步/ }).closest('section')!;
  expect(within(actions).getByText('调查配置失败')).toBeTruthy();
  expect(within(actions).queryByText('离线支持哪些格式？')).toBeNull();
  expect(screen.queryByRole('heading', { name: /风险/ })).toBeNull();

  fireEvent.click(screen.getByText('调查配置失败').closest('li')!.querySelector('summary')!);
  fireEvent.click(screen.getByRole('button', { name: '定位转写 2' }));

  expect(
    screen.getByText('小林先调查配置失败，下次会前给结论。').closest('li')?.dataset.selected
  ).toBe('true');
});

it('exports classified evidence, unknowns and complete raw transcript even while analysis is behind', () => {
  const record = meeting().record!;
  const markdown = meetingMarkdown({ ...record, processedThrough: 1 });
  expect(markdown).toContain('已整理 1/2 段');
  expect(markdown).toContain('## 需求\n- 支持离线回放 [转写 1]');
  expect(markdown).toContain('## 问题\n- 语音配置失败，原因待查');
  expect(markdown).toContain('负责人：小林；期限：下次会前');
  expect(markdown).toContain('[2] 5s 小林先调查配置失败，下次会前给结论。');
});

it('keeps capture limitations visible and in exports even after all saved transcript is summarized', async () => {
  const m = meeting();
  m.record!.finalized = true;
  m.record!.captureIssues = [{ captureId: 'capture', atMs: 5000, reason: 'timeout' }];
  render(<MeetingRecordPane meeting={m} embedded />);
  expect(await screen.findByText('1 次采集中断 · 请核对中断处')).toBeTruthy();
  expect(screen.getByText(/语音收尾超时，末尾转写可能缺失/)).toBeTruthy();
  const markdown = meetingMarkdown(m.record!);
  expect(markdown).toContain('已整理全部保存的转写不代表会议信息完整');
  expect(markdown).toContain('5s：语音收尾超时');
});

it('plays nearby audio directly and retains the selected transcript without claiming exact alignment', async () => {
  Element.prototype.scrollIntoView = vi.fn();
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const m = meeting();
  m.record!.audioIds = ['audio'];
  m.record!.sources[1]!.elapsedMs = 18000;
  m.record!.audioSegments = [
    {
      attachmentId: 'audio',
      captureId: 'capture',
      sequence: 0,
      startMs: 0,
      endMs: 17000,
      complete: false
    }
  ];
  render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: '原始转写' }));
  fireEvent.click(screen.getByRole('button', { name: '回听转写 2 附近录音' }));
  const player = screen.getByLabelText<HTMLAudioElement>('会议录音回放 1');
  Object.defineProperty(player, 'readyState', { configurable: true, value: 1 });
  Object.defineProperty(player, 'duration', { configurable: true, value: 17 });
  fireEvent.loadedMetadata(player);
  expect(player.currentTime).toBe(9);
  expect(screen.getByText(m.record!.sources[1]!.text).closest('li')?.dataset.selected).toBe('true');
  expect(player.closest('[role=tabpanel]')).toBeNull();
  expect(player.closest('.sess-meeting-audio')?.getAttribute('data-selected')).toBe('true');
  expect(screen.getByText('已定位附近录音 · 转写时间与发言时间可能有偏差')).toBeTruthy();
  expect(screen.getByText(/中断恢复，末尾可能缺失/)).toBeTruthy();
  expect(play).toHaveBeenCalledOnce();
  play.mockRestore();
});

it('does not invent audio alignment for missing, legacy or distant audio', () => {
  const m = meeting().record!;
  m.audioIds = ['first', 'second', 'legacy'];
  m.audioSegments = [
    {
      attachmentId: 'first',
      captureId: 'a',
      sequence: 0,
      startMs: 0,
      endMs: 60_000,
      complete: true
    },
    {
      attachmentId: 'second',
      captureId: 'a',
      sequence: 1,
      startMs: 59_900,
      endMs: 120_000,
      complete: true
    },
    {
      attachmentId: 'not-saved',
      captureId: 'b',
      sequence: 0,
      startMs: 180_000,
      endMs: 240_000,
      complete: true
    }
  ];
  expect(nearbyMeetingAudio(m, { elapsedMs: 59_950 })?.attachmentId).toBe('second');
  expect(nearbyMeetingAudio(m, { elapsedMs: 125_000 })?.attachmentId).toBe('second');
  expect(nearbyMeetingAudio(m, { elapsedMs: 160_000 })).toBeUndefined();
  expect(nearbyMeetingAudio(m, { elapsedMs: 180_001 })).toBeUndefined();
  expect(nearbyMeetingAudio(m, { elapsedMs: -1 })).toBeUndefined();
  m.audioSegments![1]!.captureId = 'next-capture';
  expect(nearbyMeetingAudio(m, { elapsedMs: 60_000, captureId: 'a' })?.attachmentId).toBe('first');
  expect(
    nearbyMeetingAudio(m, { elapsedMs: 60_000, captureId: 'next-capture' })?.attachmentId
  ).toBe('second');
  expect(
    nearbyMeetingAudio({ ...m, audioSegments: undefined }, { elapsedMs: 5000 })
  ).toBeUndefined();
});

it('keeps a long meeting to one player, stops the previous segment, and preserves selection as recording grows', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const m = meeting();
  m.record!.audioIds = Array.from({ length: 120 }, (_, i) => `audio-${i}`);
  const { container, rerender } = render(<MeetingRecordPane meeting={m} embedded />);
  const first = await screen.findByLabelText('会议录音回放 1');
  expect(container.querySelectorAll('audio')).toHaveLength(1);
  expect((screen.getByRole('button', { name: '上一段录音' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  const paused = vi.spyOn(first as HTMLAudioElement, 'pause');
  fireEvent.click(screen.getByRole('button', { name: '下一段录音' }));
  expect(paused).toHaveBeenCalled();
  expect(screen.getByLabelText('会议录音回放 2')).toBeTruthy();
  expect(container.querySelectorAll('audio')).toHaveLength(1);
  m.record!.audioIds.push('new-audio');
  rerender(<MeetingRecordPane meeting={m} embedded />);
  expect(screen.getByLabelText('会议录音回放 2')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '上一段录音' }));
  expect(screen.getByLabelText('会议录音回放 1')).toBeTruthy();
  const selector = screen.getByRole('combobox', { name: '录音片段' });
  fireEvent.mouseDown(selector);
  fireEvent.change(selector, { target: { value: '片段 121' } });
  fireEvent.click(await screen.findByText('片段 121 / 121'));
  expect(screen.getByLabelText('会议录音回放 121')).toBeTruthy();
  expect((screen.getByRole('button', { name: '下一段录音' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(play).not.toHaveBeenCalled();
});

it('plays the selected phone attachment through the native transport and releases its URL', async () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  const read = vi
    .spyOn(api, 'readAgentAttachmentBlob')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(new Blob(['segment'], { type: 'audio/mp4' }));
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:segment');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    const m = meeting();
    m.record!.audioIds = ['saved-audio'];
    const view = render(<MeetingRecordPane meeting={m} embedded />);
    fireEvent.click(await screen.findByRole('button', { name: '重试播放' }));
    const player = screen.getByLabelText('会议录音回放 1');
    await waitFor(() => expect(player.getAttribute('src')).toBe('blob:segment'));
    expect(read).toHaveBeenCalledWith('saved-audio', expect.any(AbortSignal));
    view.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:segment');
  } finally {
    read.mockRestore();
    create.mockRestore();
    revoke.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('resets the active tab and audio selection when opening another meeting', async () => {
  const m = meeting();
  m.record!.audioIds = ['first', 'second'];
  const { rerender } = render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: '原始转写' }));

  fireEvent.click(screen.getByRole('button', { name: '下一段录音' }));
  const next = meeting();
  next.record!.id = 'another-meeting';
  next.record!.audioIds = ['other-audio'];
  rerender(<MeetingRecordPane meeting={next} embedded />);
  expect(screen.getByRole('tab', { name: 'AI 整理' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByLabelText('会议录音回放 1').getAttribute('src')).toContain('other-audio');
  fireEvent.click(screen.getByRole('tab', { name: '原始转写' }));

  expect(screen.getByText(next.record!.sources[0]!.text)).toBeTruthy();
});

it('shows quoted evidence, then returns to the point with keyboard focus', async () => {
  render(<MeetingRecordPane meeting={meeting()} embedded />);
  await screen.findByText('调查配置失败');
  const details = screen.getByText('调查配置失败').closest('li')!.querySelector('details')!;
  fireEvent.click(details.querySelector('summary')!);
  expect(within(details).getByText('小林先调查配置失败，下次会前给结论。')).toBeTruthy();
  fireEvent.click(within(details).getByRole('button', { name: '定位转写 2' }));
  expect(document.activeElement?.getAttribute('data-selected')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '返回要点' }));

  await waitFor(() =>
    expect(document.activeElement?.getAttribute('aria-label')).toBe('定位转写 2')
  );
});

it('plays saved evidence only on explicit listen, seeks nearby, and exposes playback failure', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const m = meeting();
  m.record!.sources[1]!.elapsedMs = 22000;
  m.record!.audioIds = ['audio'];
  m.record!.audioSegments = [
    {
      attachmentId: 'audio',
      captureId: 'capture',
      sequence: 0,
      startMs: 0,
      endMs: 30000,
      complete: true
    }
  ];
  const { container } = render(<MeetingRecordPane meeting={m} embedded />);
  const player = (await screen.findByLabelText('会议录音回放 1')) as HTMLAudioElement;
  Object.defineProperty(player, 'readyState', { configurable: true, value: 1 });
  Object.defineProperty(player, 'duration', { configurable: true, value: 30 });
  const details = screen.getByText('调查配置失败').closest('li')!.querySelector('details')!;
  fireEvent.click(details.querySelector('summary')!);
  expect(play).not.toHaveBeenCalled();
  fireEvent.click(within(details).getByRole('button', { name: '试听转写 2 附近录音' }));
  expect(play).toHaveBeenCalledTimes(1);
  expect(player.currentTime).toBe(14);
  expect(container.querySelectorAll('audio')).toHaveLength(1);
  fireEvent.error(player);
  expect(screen.getByRole('alert').textContent).toContain('录音读取失败');
  play.mockRestore();
});

it('pins an archived snapshot while new analysis arrives and preserves its source navigation', async () => {
  const m = meeting();
  m.record!.revisions = [
    {
      revision: 1,
      at: '2026-10-24T10:00:00Z',
      callId: 'call-one',
      modelId: 'model-one',
      through: 2,
      final: false,
      digest: structuredClone(m.record!.digest!),
      captureIssues: []
    }
  ];
  const { rerender } = render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: '整理记录' }));
  expect(screen.getByText('调查配置失败')).toBeTruthy();
  m.record = {
    ...m.record!,
    revision: 2,
    digest: { ...m.record!.digest!, actions: [] },
    revisions: [
      ...m.record!.revisions!,
      { ...m.record!.revisions![0]!, revision: 2, callId: 'call-two', modelId: 'model-two' }
    ]
  };
  rerender(<MeetingRecordPane meeting={m} embedded />);
  expect(screen.getByText('调查配置失败')).toBeTruthy();
  expect(screen.getByText('调查配置失败')).toBeTruthy();
  const details = screen.getByText('调查配置失败').closest('li')!.querySelector('details')!;
  fireEvent.click(details.querySelector('summary')!);
  fireEvent.click(within(details).getByRole('button', { name: '定位转写 2' }));
  fireEvent.click(screen.getByRole('button', { name: '返回整理记录' }));
  expect(screen.queryByText('call-one')).toBeNull();
  expect(screen.getByText('调查配置失败')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('tab', { name: '整理记录' }), { key: 'Home' });
  expect(screen.getByRole('tab', { name: 'AI 整理' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByText('调查配置失败')).toBeNull();
});

it('shows an archived revision transcript coverage and capture interruptions', async () => {
  const m = meeting();
  m.record!.revisions = [
    {
      revision: 1,
      at: '2026-10-24T10:00:00Z',
      callId: 'call-one',
      modelId: 'model-one',
      through: 2,
      final: false,
      digest: structuredClone(m.record!.digest!),
      captureIssues: []
    },
    {
      revision: 2,
      at: '2026-10-24T11:00:00Z',
      callId: 'call-two',
      modelId: 'model-two',
      through: 3,
      final: true,
      digest: structuredClone(m.record!.digest!),
      captureIssues: [{ captureId: 'capture-two', atMs: 4000, reason: 'speech' }]
    }
  ];
  render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: '整理记录' }));
  // The export renders each revision's transcript coverage and interruptions;
  // the history pane must not drop them for the selected snapshot.
  expect(await screen.findByText(/转写 1–3/)).toBeTruthy();
  expect(screen.getByText(/语音服务中断，转写可能缺失/)).toBeTruthy();
});

it('names the model that produced the archived revision', async () => {
  const m = meeting();
  m.record!.revisions = [
    {
      revision: 1,
      at: '2026-10-24T10:00:00Z',
      callId: 'call-one',
      modelId: 'model-one',
      through: 2,
      final: false,
      digest: structuredClone(m.record!.digest!),
      captureIssues: []
    },
    {
      revision: 2,
      at: '2026-10-24T11:00:00Z',
      callId: 'call-two',
      modelId: 'model-two',
      through: 3,
      final: true,
      digest: structuredClone(m.record!.digest!),
      captureIssues: []
    }
  ];
  render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: '整理记录' }));
  // The export names the model behind each revision; the history pane must not
  // drop which model produced the snapshot the owner is reading.
  expect(await screen.findByText(/模型 model-two/)).toBeTruthy();
});

it('names the analysis call behind the archived revision, as the export does', async () => {
  const m = meeting();
  m.record!.revisions = [
    {
      revision: 1,
      at: '2026-10-24T10:00:00Z',
      callId: 'call-one',
      modelId: 'model-one',
      through: 2,
      final: false,
      digest: structuredClone(m.record!.digest!),
      captureIssues: []
    },
    {
      revision: 2,
      at: '2026-10-24T11:00:00Z',
      callId: 'call-two',
      modelId: 'model-two',
      through: 3,
      final: true,
      digest: structuredClone(m.record!.digest!),
      captureIssues: []
    }
  ];
  render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: '整理记录' }));
  // The export names each revision's call id ("调用 call-two"); the history pane
  // must not drop which call produced the snapshot the owner is reading.
  expect(await screen.findByText(/调用 call-two/)).toBeTruthy();
});

it('shows how much of the transcript the live notes have organized', async () => {
  const m = meeting();
  // Two organized segments of three saved: the export names 已整理 2/3 段, so the
  // live notes pane must not silently imply the whole transcript is summarized.
  m.record!.sources = [
    ...m.record!.sources,
    { position: 3, elapsedMs: 8000, text: '离线格式以 PDF 和 Markdown 为主。' }
  ];
  render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: 'AI 整理' }));
  expect(await screen.findByText(/已整理 2\/3 段/)).toBeTruthy();
});

it('loads history on demand and retries a failed read without claiming an empty archive', async () => {
  const m = meeting();
  const archive = {
    ...m.record!,
    revisions: [
      {
        revision: 1,
        at: '2026-10-24T10:00:00Z',
        callId: 'recorded-call',
        modelId: 'recorded-model',
        through: 2,
        final: false,
        digest: m.record!.digest!,
        captureIssues: []
      }
    ]
  };
  const read = vi
    .spyOn(api, 'apiQuery')
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValueOnce({ meeting: archive });
  render(<MeetingRecordPane meeting={m} embedded />);
  await screen.findByRole('tab', { name: '整理记录' });
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: '整理记录' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    '整理记录读取失败，请重试。重试'
  );
  expect(screen.queryByText(/暂无整理记录/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('调查配置失败')).toBeTruthy();
  expect(screen.queryByText('recorded-call')).toBeNull();
  expect(read).toHaveBeenLastCalledWith(
    '/api/v1/sessions/session/meeting',
    expect.objectContaining({ query: { history: 1 } })
  );
  read.mockRestore();
});

it('shows the follow-up research progress beside its toggle', async () => {
  const m = meeting();
  m.record!.research = { enabled: true, epoch: 1, status: 'running' };
  render(<MeetingControls meeting={m} />);
  fireEvent.click(screen.getByRole('button', { name: '友声设置' }));
  // The backend projects research.status on every read and ships a label for
  // it; the settings pane must not reduce follow-up to an on/off switch.
  expect(await screen.findByText(/正在查证/)).toBeTruthy();
});

it('retries the ordinary meeting task without duplicating its process or conclusions', async () => {
  const m = meeting();
  m.analyze = vi.fn().mockResolvedValue(undefined);
  m.record = { ...m.record!, analysis: 'failed', error: '模型暂不可用' };
  render(<MeetingControls meeting={m} />);
  expect(await screen.findByText('模型暂不可用')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试整理' }));
  expect(m.analyze).toHaveBeenCalledWith(true);
  expect(screen.queryByLabelText('会议整理过程')).toBeNull();
  expect(screen.queryByText('调查配置失败')).toBeNull();
});

it('keeps a failed analysis distinct from a running recorder and does not promise a pending result', async () => {
  const m = meeting();
  m.recording = true;
  m.analysisBusy = true;
  m.record = {
    ...m.record!,
    status: 'recording',
    analysis: 'failed',
    error: '模型暂不可用',
    digest: undefined
  };
  render(
    <>
      <MeetingControls meeting={m} />
      <MeetingRecordPane meeting={m} embedded />
    </>
  );
  expect(await screen.findByText('录音中')).toBeTruthy();
  expect(screen.getByText(/录音仍在继续/)).toBeTruthy();
  expect((screen.getByRole('button', { name: '正在重试…' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(screen.queryByText('等待整理结果')).toBeNull();
  expect((screen.getByRole('button', { name: /^暂停$/ }) as HTMLButtonElement).disabled).toBe(
    false
  );
});

it('groups cited points by topic and shows only live recent discussion', async () => {
  Element.prototype.scrollIntoView = vi.fn();
  const m = meeting();
  m.record!.status = 'recording';
  m.record!.digest!.requirements![0].topic = '离线回放';
  m.record!.digest!.actions[0].topic = '离线回放';
  m.record!.digest!.currentDiscussion = [{ text: '正在核对配置失败', sources: [2] }];
  const { rerender } = render(<MeetingRecordPane meeting={m} embedded />);
  const topic = (await screen.findByRole('heading', { name: '离线回放' })).closest('section')!;
  expect(within(topic).getByText('支持离线回放')).toBeTruthy();
  expect(within(topic).queryByText('调查配置失败')).toBeNull();
  const actions = screen.getByRole('heading', { name: '下一步' }).closest('section')!;
  expect(within(actions).getByText('调查配置失败')).toBeTruthy();
  expect(within(actions).getByText('离线回放')).toBeTruthy();
  expect(screen.getByRole('heading', { name: '当前正在聊' })).toBeTruthy();
  fireEvent.click(
    within(actions).getByText('调查配置失败').closest('li')!.querySelector('summary')!
  );
  fireEvent.click(within(actions).getByRole('button', { name: '定位转写 2' }));
  expect(
    screen.getByText('小林先调查配置失败，下次会前给结论。').closest('li')?.dataset.selected
  ).toBe('true');
  fireEvent.click(screen.getByRole('tab', { name: 'AI 整理' }));
  m.record = { ...m.record!, status: 'ended' };
  rerender(<MeetingRecordPane meeting={m} embedded />);
  expect(screen.queryByRole('heading', { name: '当前正在聊' })).toBeNull();
  const markdown = meetingMarkdown(m.record!);
  expect(markdown).toContain('## 离线回放');
  expect(markdown).toContain('离线回放：调查配置失败');
  expect(markdown.split('## 原始转写')[0]!.split('调查配置失败')).toHaveLength(2);
  expect(markdown).not.toContain('正在核对配置失败');
});

it('keeps full transcript opt-in while the recording strip updates its short caption', async () => {
  const { MeetingTranscript } =
    await import('../../../../packages/plugins/src/modules/meeting/client/surfaces');
  const m = meeting();
  m.recording = true;
  m.interim = '新的发言正在识别';
  m.record!.sources.push(
    { position: 3, elapsedMs: 6000, text: '随后讨论三' },
    { position: 4, elapsedMs: 7000, text: '随后讨论四' },
    { position: 5, elapsedMs: 8000, text: '随后讨论五' }
  );
  const view = render(
    <>
      <MeetingTranscript meeting={m} />
      <MeetingControls meeting={m} />
    </>
  );
  const transcript = await screen.findByRole('region', { name: '实时转写与友声' });
  expect(within(transcript).queryByText(m.record!.sources[0].text)).toBeNull();
  expect(within(transcript).getByText(m.record!.sources.at(-1)!.text)).toBeTruthy();
  expect(screen.getByLabelText('当前转写').textContent).toContain(m.interim);
  fireEvent.click(within(transcript).getByRole('button', { name: '展开原文' }));
  expect(within(transcript).getByText(m.record!.sources[0].text)).toBeTruthy();
  m.interim = '';
  view.rerender(
    <>
      <MeetingTranscript meeting={m} />
      <MeetingControls meeting={m} />
    </>
  );
  expect(screen.getByLabelText('当前转写').textContent).toContain('正在听，请说话…');
  expect(screen.getByLabelText('当前转写').textContent).not.toContain(
    m.record!.sources.at(-1)!.text
  );
  expect(within(transcript).getByText(m.record!.sources[0].text)).toBeTruthy();
});

it('puts cross-topic conclusions and assignments before detail without duplicating cited facts', async () => {
  const m = meeting();
  const digest = m.record!.digest!;
  digest.overview = [{ text: '离线回放仍受配置问题阻碍，先调查原因。', sources: [1, 2] }];
  digest.decisions = [{ text: '先调查配置问题', topic: '离线回放', sources: [2] }];
  digest.actions[0].topic = '离线回放';
  digest.requirements![0].topic = '离线回放';
  render(<MeetingRecordPane meeting={m} embedded />);
  await screen.findByRole('heading', { name: '核心内容' });
  expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([
    '核心内容',
    '已定事项',
    '下一步',
    '待确认',
    '离线回放',
    '问题'
  ]);
  expect(screen.getAllByText('先调查配置问题')).toHaveLength(1);
  expect(screen.getAllByText('调查配置失败')).toHaveLength(1);
  expect(screen.getByText('负责人：小林')).toBeTruthy();
  expect(screen.getByText('期限：下次会前')).toBeTruthy();
  const markdown = meetingMarkdown(m.record!);
  expect(markdown.indexOf('## 核心内容')).toBeLessThan(markdown.indexOf('## 已定事项'));
  expect(markdown.indexOf('## 下一步')).toBeLessThan(markdown.indexOf('## 离线回放'));
});

it('keeps all long-list actions accessible, filters by stated owner, and recovers when assignments change', async () => {
  const m = meeting();
  m.record!.digest!.overview = [{ text: '概览与待办共用来源', sources: [2] }];
  m.record!.digest!.actions = Array.from({ length: 5 }, (_, i) => ({
    text: `行动 ${i + 1}`,
    owner: i === 4 ? '小周' : '小林',
    due: '待确认',
    sources: [2]
  }));
  const { rerender } = render(<MeetingRecordPane meeting={m} embedded />);
  await screen.findByText('行动 1');
  expect(screen.queryByText('行动 5')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开全部下一步' }));
  expect(screen.getByText('行动 5')).toBeTruthy();
  expect(meetingMarkdown(m.record!)).toContain('行动 5');
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '按负责人筛选待办' }));
  fireEvent.click(await screen.findByText('小周', { selector: '.ant-select-item-option-content' }));
  expect(screen.queryByText('行动 1')).toBeNull();
  expect(screen.getByText('行动 5')).toBeTruthy();
  const point = screen.getByText('行动 5').closest('li')!;
  fireEvent.click(point.querySelector('summary')!);
  fireEvent.click(within(point).getByRole('button', { name: '定位转写 2' }));
  fireEvent.click(screen.getByRole('button', { name: '返回要点' }));
  await waitFor(() =>
    expect(document.activeElement?.getAttribute('data-meeting-reference')).toBe('2')
  );
  expect(document.activeElement?.closest('li')?.textContent).toContain('行动 5');
  expect(screen.queryByText('行动 1')).toBeNull();
  m.record = {
    ...m.record!,
    digest: { ...m.record!.digest!, actions: m.record!.digest!.actions.slice(0, 4) }
  };
  rerender(<MeetingRecordPane meeting={m} embedded />);
  expect(screen.getByText('行动 1')).toBeTruthy();
  expect(screen.queryByText('行动 5')).toBeNull();
});

it('keeps keyboard tab focus after returning from a cited transcript', async () => {
  render(<MeetingRecordPane meeting={meeting()} embedded />);
  const point = (await screen.findByText('调查配置失败')).closest('li')!;
  fireEvent.click(point.querySelector('summary')!);
  fireEvent.click(within(point).getByRole('button', { name: '定位转写 2' }));
  fireEvent.click(screen.getByRole('button', { name: '返回要点' }));
  await waitFor(() =>
    expect(document.activeElement?.getAttribute('data-meeting-reference')).toBe('2')
  );
  const notes = screen.getByRole('tab', { name: 'AI 整理' });
  notes.focus();
  fireEvent.keyDown(notes, { key: 'ArrowRight' });
  const transcript = screen.getByRole('tab', { name: '原始转写' });
  expect(document.activeElement).toBe(transcript);
  fireEvent.keyDown(transcript, { key: 'Home' });
  expect(notes.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(notes);
});

it('revalidates cached meeting exports and preserves content on denied read for retry', async () => {
  const m = meeting();
  m.record!.revisions = [];
  const read = vi
    .spyOn(api, 'apiQuery')
    .mockRejectedValueOnce(new Error('permission_denied'))
    .mockResolvedValueOnce({ meeting: m.record });
  const create = vi.fn().mockReturnValue('blob:meeting');
  Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('button', { name: '导出' }));
  expect(await screen.findByText('导出失败，请重试。')).toBeTruthy();
  expect(create).not.toHaveBeenCalled();
  expect(screen.getByText('调查配置失败')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '导出' }));
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenLastCalledWith(
    '/api/v1/sessions/session/meeting',
    expect.objectContaining({ query: { history: 1 } })
  );
  read.mockRestore();
  click.mockRestore();
});

it('aborts an in-flight export when the meeting changes and never downloads the old response', async () => {
  const m = meeting();
  let finish!: (value: unknown) => void;
  let signal!: AbortSignal;
  const read = vi.spyOn(api, 'apiQuery').mockImplementation((_url, options) => {
    signal = options!.signal!;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const create = vi.fn().mockReturnValue('blob:meeting');
  Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
  const { rerender } = render(<MeetingRecordPane meeting={m} embedded />);
  fireEvent.click(await screen.findByRole('button', { name: '导出' }));
  const next = meeting();
  next.record!.id = 'another-meeting';
  next.record!.sessionId = 'another-session';
  rerender(<MeetingRecordPane meeting={next} embedded />);
  expect(signal.aborted).toBe(true);
  finish({ meeting: m.record });
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '导出' }) as HTMLButtonElement).disabled).toBe(false)
  );
  expect(create).not.toHaveBeenCalled();
  read.mockRestore();
});

it('recovers backlink reads and drops an old confirmation after the authoritative list changes', async () => {
  const m = meeting();
  const title = m.record!.digest!.actions[0]!.text;
  const source = {
    sessionId: m.record!.sessionId,
    meetingId: m.record!.id,
    revision: 1,
    index: 0,
    originRevision: 1,
    originIndex: 0
  };
  const read = vi.mocked(api.apiGet);
  read.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ todos: [] });
  render(<MeetingRecordPane meeting={m} embedded />);
  expect(await screen.findByText('关联待办暂不可读。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.queryByText('关联待办暂不可读。')).toBeNull());
  const todo = { id: 'saved', title, completed: false, meetingAction: source };
  read.mockResolvedValueOnce({ todos: [todo] });
  const create = vi.spyOn(api, 'apiCommand').mockResolvedValueOnce({ todo });
  fireEvent.click(screen.getAllByRole('button', { name: '加入我的待办' })[0]!);
  const preview = within(await screen.findByRole('dialog', { name: '加入我的待办' }));
  expect(preview.getByText('会议行动项 · 转写 2')).toBeTruthy();
  expect(preview.getByText(/负责人 · 小林/)).toBeTruthy();
  expect(preview.getByText(/会议期限 · 下次会前/)).toBeTruthy();
  expect(preview.getByRole<HTMLInputElement>('textbox', { name: /我的截止日期/ }).value).toBe('');
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(preview.getByRole('button', { name: '确认加入' }));
  expect(await screen.findByRole('link', { name: '查看待办 ' + title })).toBeTruthy();
  expect(create).toHaveBeenCalledWith('/api/v1/personal-todos', {
    fromMeeting: {
      meetingId: source.meetingId,
      sessionId: source.sessionId,
      revision: 1,
      index: 0
    }
  });
  await waitFor(() => expect(read.mock.calls.length).toBeGreaterThanOrEqual(3));
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByRole('link', { name: '查看待办 ' + title })).toBeNull());
  create.mockRestore();
});

it('submits only the personal edits after preview and keeps them available after failure', async () => {
  const user = userEvent.setup();
  const create = vi.spyOn(api, 'apiCommand').mockRejectedValue(new Error('暂时无法创建待办'));
  render(<MeetingRecordPane meeting={meeting()} embedded />);
  const open = (await screen.findAllByRole('button', { name: '加入我的待办' }))[0]!;
  fireEvent.click(open);
  fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape', keyCode: 27 });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(open);
  const preview = within(await screen.findByRole('dialog'));
  const title = preview.getByRole('textbox', { name: '待办名称' });
  const submit = preview.getByRole<HTMLButtonElement>('button', { name: '确认加入' });
  fireEvent.change(title, { target: { value: '  ' } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(title, { target: { value: '核对配置错误报告' } });
  fireEvent.change(preview.getByRole('textbox', { name: /验收目标/ }), {
    target: { value: '报告附上复现日志' }
  });
  const date = preview.getByRole('textbox', { name: /我的截止日期/ });
  await user.click(date);
  await user.paste('2026-02-30');
  await user.tab();
  expect(submit.disabled).toBe(true);
  await user.click(date);
  await user.keyboard('{Control>}a{/Control}');
  await user.paste('2026-11-13');
  await user.tab();
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(await preview.findByText('暂时无法创建待办')).toBeTruthy();
  expect(create).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith('/api/v1/personal-todos', {
    fromMeeting: { meetingId: 'meeting', sessionId: 'session', revision: 1, index: 0 },
    title: '核对配置错误报告',
    acceptance: '报告附上复现日志',
    confirmedDue: { date: '2026-11-13', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  });
  expect(preview.getByDisplayValue('报告附上复现日志')).toBeTruthy();
  create.mockRestore();
});

it('shows saved segment duration before metadata and pauses playback during capture', async () => {
  const m = meeting();
  m.record!.audioIds = ['audio'];
  m.record!.audioSegments = [
    {
      attachmentId: 'audio',
      captureId: 'capture',
      sequence: 0,
      startMs: 0,
      endMs: 17000,
      complete: true
    }
  ];
  const view = render(<MeetingRecordPane meeting={m} embedded />);
  expect(
    (await screen.findByRole('slider', { name: '播放进度' })).getAttribute('aria-valuetext')
  ).toBe('0:00 / 0:17');
  const pause = vi.spyOn(screen.getByLabelText('会议录音回放 1') as HTMLAudioElement, 'pause');
  view.rerender(<MeetingRecordPane meeting={{ ...m, recording: true }} embedded />);
  expect(pause).toHaveBeenCalled();
  expect(
    (screen.getByRole('button', { name: '播放音频：会议录音回放 1' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect((screen.getByRole('slider', { name: '播放进度' }) as HTMLInputElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('tab', { name: '原始转写' }));
  expect(
    (screen.getByRole('button', { name: '回听转写 2 附近录音' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect(screen.getByText('暂停录音后可回听，避免回放声音被再次录入。')).toBeTruthy();
  view.rerender(<MeetingRecordPane meeting={m} embedded />);
  expect(
    (screen.getByRole('button', { name: '播放音频：会议录音回放 1' }) as HTMLButtonElement).disabled
  ).toBe(false);
  expect((screen.getByRole('slider', { name: '播放进度' }) as HTMLInputElement).disabled).toBe(
    false
  );
});

it('uses one recording on mobile while pausing, resuming and returning from the final notes', async () => {
  const form = await import('@keeco/shared/hooks/useMobileForm');
  const mobile = vi.spyOn(form, 'useMobileForm').mockReturnValue(true);
  const m = {
    ...meeting(),
    open: true,
    start: vi.fn(),
    stop: vi.fn(),
    transcriptionModel: 'speech'
  };
  const pane = (status: 'recording' | 'paused' | 'ended') => {
    const current = { ...m, recording: status === 'recording', record: { ...m.record!, status } };
    return (
      <MeetingRecordPane
        embedded
        meeting={current}
        controls={<MeetingControls meeting={current} />}
      />
    );
  };
  try {
    const view = render(pane('recording'));
    fireEvent.click(screen.getByRole('button', { name: '暂停录音' }));
    expect(m.stop).toHaveBeenCalledWith('paused');
    view.rerender(pane('paused'));
    expect(screen.getByText('录音已暂停')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续录音' }));
    expect(m.start).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '回顾决定' }));
    fireEvent.click(screen.getByRole('tab', { name: '原始转写' }));
    view.rerender(pane('ended'));
    expect(screen.getByRole('tab', { name: '会议纪要' }).getAttribute('aria-selected')).toBe(
      'true'
    );
    fireEvent.click(screen.getByRole('button', { name: '返回会话' }));
    expect(m.setOpen).toHaveBeenCalledWith(false);
  } finally {
    mobile.mockRestore();
  }
});

it('checks native export access before staging a file and never reports cancellation as saved', async () => {
  const carrier = await import('@keeco/shared/api/mobileNativeTransport');
  const device = await import('@keeco/shared/api/mobileDevice');
  const { exportMeetingFile } =
    await import('../../../../packages/plugins/src/modules/meeting/client/meetingExport');
  const native = vi.spyOn(carrier, 'hasMobileNativeCarrier').mockReturnValue(true);
  const capabilities = vi
    .spyOn(device, 'mobileDeviceCapabilities')
    .mockResolvedValueOnce([])
    .mockResolvedValue(['file.export']);
  const upload = vi
    .spyOn(api, 'uploadAgentAttachment')
    .mockResolvedValue({ id: 'local-id' } as Awaited<ReturnType<typeof api.uploadAgentAttachment>>);
  const action = vi
    .spyOn(device, 'performMobileDeviceAction')
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockResolvedValueOnce({ status: 'completed' });
  const transcript = new File(['[]'], '未保存转写.json', { type: 'application/json' });
  const signal = new AbortController().signal;
  try {
    await expect(exportMeetingFile(transcript, signal)).rejects.toThrow('此设备暂不支持文件导出');
    expect(upload).not.toHaveBeenCalled();
    await expect(exportMeetingFile(transcript, signal)).resolves.toBe(false);
    await expect(exportMeetingFile(transcript, signal)).resolves.toBe(true);
    expect(action).toHaveBeenLastCalledWith('file.export', { attachmentId: 'local-id' }, signal);
  } finally {
    native.mockRestore();
    capabilities.mockRestore();
    upload.mockRestore();
    action.mockRestore();
  }
});
