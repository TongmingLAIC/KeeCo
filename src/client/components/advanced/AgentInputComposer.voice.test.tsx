import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentInputComposer as Composer, type AgentInputComposerProps } from './AgentInputComposer';
import { MobileHomeComposerContext } from '../mobile/MobileHomeComposerContext';
import { RecordingTestHost } from '../../../../packages/plugins/src/modules/speech/client/RecordingTestHost';
function AgentInputComposer(props: AgentInputComposerProps) {
  return (
    <RecordingTestHost>
      <Composer {...props} />
    </RecordingTestHost>
  );
}

const speech = vi.hoisted(() => ({
  available: false,
  status: 'idle' as 'idle' | 'listening' | 'transcribing',
  error: undefined as string | undefined,
  preference: vi.fn(),
  streamStart: vi.fn(),
  streamStop: vi.fn()
}));

vi.mock('../../shared/host/useHostFeature', () => ({
  useHostFeature: () => speech.available
}));
vi.mock('@keeco/shared/pluginUI/speech', () => ({
  useSpeechServices: () => ({
    fetchPreference: speech.preference,
    subscribePreference: (listener: () => void) => {
      window.addEventListener('keeco:asr-preference-changed', listener);
      return () => window.removeEventListener('keeco:asr-preference-changed', listener);
    }
  })
}));
vi.mock('../../../../packages/plugins/src/modules/speech/client/useStreamingSpeechInput', () => ({
  useStreamingSpeechInput: () => ({
    supported: true,
    status: speech.status,
    error: speech.error,
    startListening: speech.streamStart,
    toggleListening: speech.streamStart,
    stopListening: speech.streamStop,
    clearError: vi.fn()
  })
}));

const browserStart = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  speech.available = false;
  speech.status = 'idle';
  speech.error = undefined;
  speech.preference.mockResolvedValue({ mode: 'browser' });
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  vi.stubGlobal(
    'webkitSpeechRecognition',
    class {
      start = browserStart;
      stop = vi.fn();
      abort = vi.fn();
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openComposer() {
  const onValueChange = vi.fn();
  render(
    <AgentInputComposer value="保留我的草稿" onValueChange={onValueChange} onSubmit={vi.fn()} />
  );
  return onValueChange;
}

it('offers direct dictation on the empty phone home and restores send for a draft', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const send = vi.fn();
  const home = (value: string, attachments?: AgentInputComposerProps['attachments']) => (
    <MobileHomeComposerContext value>
      <AgentInputComposer
        actionLayout="single"
        attachments={attachments}
        value={value}
        onValueChange={vi.fn()}
        onSubmit={send}
      />
    </MobileHomeComposerContext>
  );
  speech.available = true;
  const { rerender } = render(home(''));
  fireEvent.click(await screen.findByRole('button', { name: '语音输入' }));
  expect(speech.streamStart).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  rerender(
    home('', [
      {
        localId: 'file',
        name: '说明.pdf',
        mediaType: 'application/pdf',
        sizeBytes: 12,
        state: 'error'
      }
    ])
  );
  expect(screen.queryByRole('button', { name: '语音输入' })).toBeNull();
  expect(screen.getByRole('button', { name: '发送消息' }).hasAttribute('disabled')).toBe(true);
  rerender(home('第一行\n第二行'));
  expect(screen.queryByRole('button', { name: '语音输入' })).toBeNull();
  expect(screen.getByRole('button', { name: '语音与录制' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(send).toHaveBeenCalledOnce();
});

it('shows only one microphone and opens recording only after a menu choice', async () => {
  const meeting = vi.fn();
  render(
    <AgentInputComposer
      value="保留草稿"
      onValueChange={vi.fn()}
      onSubmit={vi.fn()}
      slotActions={[{ id: 'meeting', label: '会议模式', onExecute: meeting }]}
      slotActionsLabel="语音与会议"
    />
  );
  const group = await screen.findByRole('group', { name: '语音与会议' });
  const trigger = await within(group).findByRole('button', { name: '语音与会议' });
  expect(within(group).getAllByRole('button')).toHaveLength(1);
  expect(trigger.textContent).toBe('');
  fireEvent.click(trigger);
  expect(speech.streamStart).not.toHaveBeenCalled();
  expect(meeting).not.toHaveBeenCalled();
  fireEvent.keyDown(await screen.findByRole('menu', { name: '语音与会议' }), { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('menuitem', { name: '会议模式' }));
  expect(meeting).toHaveBeenCalledOnce();
  expect(browserStart).not.toHaveBeenCalled();
  expect(speech.streamStart).not.toHaveBeenCalled();
});

it('starts dictation only after choosing it from the microphone menu', async () => {
  speech.available = true;
  speech.preference.mockResolvedValue({ mode: 'stream' });
  const meeting = vi.fn();
  render(
    <AgentInputComposer
      value="保留草稿"
      onValueChange={vi.fn()}
      onSubmit={vi.fn()}
      slotActions={[{ id: 'meeting', label: '会议模式', onExecute: meeting }]}
      slotActionsLabel="语音与会议"
    />
  );
  await startDictation('语音与会议');
  expect(speech.streamStart).toHaveBeenCalledOnce();
  expect(meeting).not.toHaveBeenCalled();
});

it('disables dictation during a meeting without exposing redundant settings', async () => {
  const meeting = vi.fn();
  const settings = vi.fn();
  render(
    <AgentInputComposer
      value="草稿"
      onValueChange={vi.fn()}
      onSubmit={vi.fn()}
      slotActions={[{ id: 'meeting', label: '会议模式', onExecute: meeting }]}
      slotActionsLabel="语音与会议"
      slotDisabledReason="会议正在使用麦克风"
      onConfigureActions={settings}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '语音与会议' }));
  const mic = await screen.findByRole('menuitem', { name: '语音输入' });
  expect(mic.getAttribute('aria-disabled')).toBe('true');
  expect(screen.getByRole('menuitem', { name: '会议模式' }).getAttribute('aria-disabled')).not.toBe(
    'true'
  );
  expect(screen.queryByText('语音与录制设置')).toBeNull();
  expect(settings).not.toHaveBeenCalled();
  expect(browserStart).not.toHaveBeenCalled();
  expect(speech.streamStart).not.toHaveBeenCalled();
  expect(meeting).not.toHaveBeenCalled();
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '草稿'
  );
});

async function startDictation(label = '语音与录制') {
  fireEvent.click(await screen.findByRole('button', { name: label }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '语音输入' }));
}

it('stops active dictation in one click without opening another menu', async () => {
  speech.available = true;
  speech.status = 'listening';
  openComposer();
  const stop = await screen.findByRole('button', { name: '停止语音输入' });
  speech.streamStop.mockClear();
  fireEvent.click(stop);
  expect(speech.streamStop).toHaveBeenCalledOnce();
  expect(screen.queryByRole('menu')).toBeNull();
});
it('explains unavailable local ASR inline without starting recognition or changing the draft', async () => {
  const change = openComposer();
  await startDictation();
  await screen.findByText(/当前设备的语音服务不可用/);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(browserStart).not.toHaveBeenCalled();
  expect(speech.streamStart).not.toHaveBeenCalled();
  expect(change).not.toHaveBeenCalled();
});
it('does not treat a Web Speech constructor as a desktop recognizer', async () => {
  speech.available = true;
  openComposer();
  await startDictation();
  expect(speech.streamStart).toHaveBeenCalledOnce();
  expect(speech.preference).not.toHaveBeenCalled();
  expect(browserStart).not.toHaveBeenCalled();
});
it('uses the explicitly selected stream service on a capable desktop host', async () => {
  speech.available = true;
  speech.preference.mockResolvedValue({ mode: 'stream' });
  openComposer();
  await startDictation();
  expect(speech.streamStart).toHaveBeenCalledOnce();
  expect(browserStart).not.toHaveBeenCalled();
});
it('uses the same model service on the web without falling back to browser recognition', async () => {
  vi.stubGlobal('keecoHost', undefined);
  speech.available = true;
  openComposer();
  await startDictation();
  expect(browserStart).not.toHaveBeenCalled();
  expect(speech.streamStart).toHaveBeenCalledOnce();
});
it('ignores legacy provider preference events', async () => {
  speech.available = true;
  openComposer();
  speech.preference.mockResolvedValue({ mode: 'stream' });
  window.dispatchEvent(new Event('keeco:asr-preference-changed'));
  expect(speech.preference).not.toHaveBeenCalled();
  await startDictation();
  expect(speech.streamStart).toHaveBeenCalledOnce();
});

it('takes mobile owners straight to settings for an unconfigured service', async () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  vi.stubGlobal('keecoHost', undefined);
  speech.available = true;
  speech.error = '流式语音识别未配置';
  const settings = vi.fn();
  render(
    <AgentInputComposer
      value="原草稿"
      onValueChange={vi.fn()}
      onSubmit={vi.fn()}
      onConfigureActions={settings}
    />
  );
  await screen.findByText('流式语音识别未配置');
  expect(screen.queryByText(/在系统设置的隐私权限/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '语音设置' }));
  expect(settings).toHaveBeenCalledOnce();
});
