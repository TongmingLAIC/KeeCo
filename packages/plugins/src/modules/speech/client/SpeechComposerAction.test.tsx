import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { SpeechComposerAction } from './SpeechComposerAction';
import { testCaptureBinding } from './testCaptureBinding';

const capture = vi.hoisted(() => ({
  transcript: (_committed: string, _interim: string) => {},
  start: vi.fn(),
  stop: vi.fn(),
  mode: 'stream',
  asrAvailable: true,
  status: 'idle',
  preference: vi.fn()
}));
vi.mock('@keeco/shared/host/useHostFeature', () => ({
  useHostFeature: () => capture.asrAvailable
}));
const { binding } = testCaptureBinding();
vi.mock('./useStreamingSpeechInput', () => ({
  useStreamingSpeechInput: ({
    onTranscriptChange
  }: {
    onTranscriptChange: typeof capture.transcript;
  }) => {
    capture.transcript = onTranscriptChange;
    return {
      supported: true,
      status: capture.status,
      startListening: capture.start,
      toggleListening: capture.start,
      stopListening: capture.stop,
      clearError: vi.fn()
    };
  }
}));
vi.mock('@keeco/shared/pluginUI/speech', () => {
  const service = { fetchPreference: capture.preference, subscribePreference: () => () => {} };
  return { useSpeechServices: () => service };
});
beforeEach(() => {
  vi.clearAllMocks();
  capture.asrAvailable = true;
  capture.status = 'idle';
  capture.preference.mockResolvedValue({ mode: 'stream' });
  vi.stubGlobal('keecoHost', { version: 1 });
});
afterEach(() => vi.unstubAllGlobals());

function Draft({ microphoneBusy = false }: { microphoneBusy?: boolean }) {
  const [value, setValue] = useState('原始草稿');
  return (
    <>
      <textarea aria-label="草稿" value={value} onChange={(e) => setValue(e.target.value)} />
      <button onClick={() => setValue('')}>发送草稿</button>
      <SpeechComposerAction
        binding={binding}
        microphoneBusy={microphoneBusy}
        scopeKey="draft"
        value={value}
        onValueChange={setValue}
        disabled={false}
        actions={[]}
      />
    </>
  );
}
/** One microphone entry opens a menu; dictation is its first choice. */
async function start() {
  fireEvent.click(await screen.findByRole('button', { name: '语音与录制' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '语音输入' }));
  expect(capture.start).toHaveBeenCalledOnce();
}
it.each(['Web', 'desktop'])(
  'explains an unavailable service before starting the microphone on %s',
  async (host) => {
    vi.stubGlobal(
      'keecoHost',
      host === 'desktop' ? { version: 1, getStatus: vi.fn(), onStatus: vi.fn() } : undefined
    );
    capture.asrAvailable = false;
    render(<Draft />);
    fireEvent.click(screen.getByRole('button', { name: '语音与录制' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '语音输入' }));
    expect(await screen.findByText('当前设备的语音服务不可用，请检查设备连接。')).toBeTruthy();
    expect(capture.start).not.toHaveBeenCalled();
  }
);
it('keeps dictation unavailable while another recording is using the microphone', async () => {
  render(<Draft microphoneBusy />);
  fireEvent.click(screen.getByRole('button', { name: '语音与录制' }));
  const item = await screen.findByRole('menuitem', { name: '语音输入' });
  expect(item.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(item);
  expect(capture.start).not.toHaveBeenCalled();
});

it('does not overwrite typing with delayed transcription', async () => {
  render(<Draft />);
  await start();
  act(() => capture.transcript('转写', ''));
  expect((screen.getByLabelText('草稿') as HTMLTextAreaElement).value).toBe('原始草稿 转写');
  fireEvent.change(screen.getByLabelText('草稿'), { target: { value: '用户改过的草稿' } });
  act(() => capture.transcript('转写的迟到结果', ''));
  expect((screen.getByLabelText('草稿') as HTMLTextAreaElement).value).toBe('用户改过的草稿');
});
it('does not refill a sent draft or write after the slot unmounts', async () => {
  const view = render(<Draft />);
  await start();
  fireEvent.click(screen.getByRole('button', { name: '发送草稿' }));
  act(() => capture.transcript('迟到结果', ''));
  expect((screen.getByLabelText('草稿') as HTMLTextAreaElement).value).toBe('');
  view.unmount();
  act(() => capture.transcript('卸载之后', ''));
  expect(screen.queryByLabelText('草稿')).toBeNull();
});
it('does not change transport when settings change during capture', async () => {
  const view = render(<Draft />);
  await start();
  capture.status = 'listening';
  view.rerender(<Draft />);
  const reads = capture.preference.mock.calls.length;
  capture.preference.mockResolvedValue({ mode: 'browser' });
  view.rerender(<Draft />);
  expect(screen.getByRole('button', { name: '停止语音输入' })).toBeTruthy();
  expect(capture.preference).toHaveBeenCalledTimes(reads);
  fireEvent.click(screen.getByRole('button', { name: '停止语音输入' }));
  expect(capture.stop).toHaveBeenCalled();
});

it('keeps recording and dictation behind one entry, without a mode or settings menu', async () => {
  const record = vi.fn();
  const configure = vi.fn();
  const props = {
    binding,
    microphoneBusy: false,
    scopeKey: 'draft',
    value: '',
    onValueChange: vi.fn(),
    disabled: false,
    actions: [{ id: 'meeting', label: '录音', onExecute: record }],
    onConfigure: configure
  };
  const view = render(<SpeechComposerAction {...props} />);
  // Nothing starts until a choice is made from the one entry.
  const entry = screen.getByRole('button', { name: '语音与录制' });
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(entry);
  expect(entry.getAttribute('aria-expanded')).toBe('true');
  expect(await screen.findByRole('menuitem', { name: '语音输入' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: '录音' }));
  expect(record).toHaveBeenCalledOnce();
  expect(capture.start).not.toHaveBeenCalled();
  // The entry reports the menu closed after the choice. The overlay itself
  // leaves with a motion that jsdom never finishes.
  await waitFor(() => expect(entry.getAttribute('aria-expanded')).toBe('false'));
  expect(screen.queryByText('语音与录制设置')).toBeNull();
  expect(configure).not.toHaveBeenCalled();
  // While dictating, the entry only stops the capture and offers nothing else.
  capture.status = 'listening';
  view.rerender(<SpeechComposerAction {...props} />);
  expect(screen.queryByRole('button', { name: '语音与录制' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '停止语音输入' }));
  expect(capture.stop).toHaveBeenCalled();
  expect(record).toHaveBeenCalledOnce();
});
