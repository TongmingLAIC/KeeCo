import { Activity } from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useStreamingSpeechInput } from './useStreamingSpeechInput';
import { testCaptureBinding } from './testCaptureBinding';

let binding: ReturnType<typeof testCaptureBinding>['binding'];

const mocks = vi.hoisted(() => ({
  captures: [] as Array<{ onFinal(text: string): void; onError(message: string): void }>,
  cancel: vi.fn(),
  stop: vi.fn(),
  models: vi.fn(),
  modelIds: [] as Array<string>,
  service: { createStream: vi.fn() }
}));
vi.mock('@keeco/shared/hooks/useSpeechModelPreferenceKey', () => ({
  useSpeechModelPreferenceKey: () => 'test-default-speech'
}));
vi.mock('./api/asrStream', async (original) => ({
  ...(await original<typeof import('./api/asrStream')>()),
  fetchSpeechModels: mocks.models
}));
vi.mock('@keeco/shared/pluginUI/speech', () => ({ useSpeechServices: () => mocks.service }));
vi.mock('./streamingSpeechCapture', () => ({
  streamingSpeechCaptureSupported: () => true,
  streamingSpeechCaptureUnsupportedMessage: () => 'unsupported',
  StreamingSpeechCapture: class {
    constructor(handlers: (typeof mocks.captures)[number], options: { asrModelId: string }) {
      mocks.modelIds.push(options.asrModelId);
      mocks.captures.push(handlers);
    }
    start = async () => {};
    stop = mocks.stop;
    cancel = mocks.cancel;
  }
}));
beforeEach(() => {
  binding = testCaptureBinding().binding;
  vi.clearAllMocks();
  mocks.captures = [];
  mocks.modelIds = [];
  mocks.stop.mockReset().mockResolvedValue(undefined);
  localStorage.setItem('test-default-speech', 'speech-model');
  mocks.models.mockResolvedValue([{ modelId: 'speech-model', name: 'speech', source: 'models' }]);
});

it('does not read models or start capture without an active recording binding', async () => {
  const view = renderHook(() =>
    useStreamingSpeechInput({ binding: undefined, onTranscriptChange: vi.fn() })
  );
  await act(() => view.result.current.startListening());
  expect(mocks.models).not.toHaveBeenCalled();
  expect(mocks.captures).toHaveLength(0);
});

it('awaits dictation shutdown on plugin revocation and rejects late transcript callbacks after unmount', async () => {
  const { binding, remove } = testCaptureBinding();
  let resolveStop!: () => void;
  mocks.stop.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        resolveStop = resolve;
      })
  );
  const onTranscriptChange = vi.fn();
  const view = renderHook(() => useStreamingSpeechInput({ binding, onTranscriptChange }));
  await act(() => view.result.current.startListening());
  let completed = false;
  let removing!: Promise<unknown>;
  act(() => {
    removing = Promise.resolve(remove()).then(() => {
      completed = true;
    });
  });
  expect(mocks.stop).toHaveBeenCalledOnce();
  view.unmount();
  act(() => mocks.captures[0]!.onFinal('must not enter the host draft'));
  expect(onTranscriptChange).not.toHaveBeenCalled();
  expect(completed).toBe(false);
  await act(async () => {
    resolveStop();
    await removing;
  });
  expect(completed).toBe(true);
});

it('does not acquire a microphone when model discovery completes after plugin revocation', async () => {
  const { binding, remove } = testCaptureBinding();
  let resolveModels!: (models: unknown[]) => void;
  mocks.models.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveModels = resolve;
      })
  );
  const view = renderHook(() => useStreamingSpeechInput({ binding, onTranscriptChange: vi.fn() }));
  let starting!: Promise<void>;
  act(() => {
    starting = view.result.current.startListening();
  });
  await act(async () => {
    await remove();
  });
  await act(async () => {
    resolveModels([{ modelId: 'speech-model', name: 'speech', source: 'models' }]);
    await starting;
  });
  expect(mocks.captures).toHaveLength(0);
  view.unmount();
});
it('ignores previous capture results and errors after a new recording starts', async () => {
  const onTranscriptChange = vi.fn();
  const view = renderHook(() => useStreamingSpeechInput({ binding, onTranscriptChange }));
  await act(() => view.result.current.startListening());
  const old = mocks.captures[0]!;
  await act(async () => view.result.current.stopListening());
  await act(() => view.result.current.startListening());
  onTranscriptChange.mockClear();
  act(() => {
    old.onFinal('old');
    old.onError('old error');
  });
  expect(onTranscriptChange).not.toHaveBeenCalled();
  expect(view.result.current.status).toBe('listening');
  act(() => mocks.captures[1]!.onFinal('current'));
  expect(onTranscriptChange).toHaveBeenCalledWith('current', '');
  view.unmount();
  onTranscriptChange.mockClear();
  act(() => mocks.captures[1]!.onFinal('late'));
  expect(onTranscriptChange).not.toHaveBeenCalled();
});
it('releases capture when a retained tab hides and resumes with an idle control', async () => {
  function Voice() {
    const speech = useStreamingSpeechInput({ binding, onTranscriptChange: vi.fn() });
    return <button onClick={() => void speech.startListening()}>{speech.status}</button>;
  }
  const view = render(
    <Activity mode="visible">
      <Voice />
    </Activity>
  );
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'idle' })));
  expect(screen.getByRole('button', { name: 'listening' })).toBeTruthy();
  view.rerender(
    <Activity mode="hidden">
      <Voice />
    </Activity>
  );
  expect(mocks.cancel).toHaveBeenCalledOnce();
  view.rerender(
    <Activity mode="visible">
      <Voice />
    </Activity>
  );
  expect(screen.getByRole('button', { name: 'idle' })).toBeTruthy();
});

it('requires an explicit model before opening the microphone or a speech stream', async () => {
  localStorage.removeItem('test-default-speech');
  const view = renderHook(() => useStreamingSpeechInput({ binding, onTranscriptChange: vi.fn() }));
  await act(() => view.result.current.startListening());
  expect(view.result.current.error).toContain('选择默认语音模型');
  expect(mocks.captures).toHaveLength(0);
  expect(mocks.models).not.toHaveBeenCalled();
});
it('rejects an unavailable saved model before opening the microphone', async () => {
  mocks.models.mockResolvedValue([]);
  const view = renderHook(() => useStreamingSpeechInput({ binding, onTranscriptChange: vi.fn() }));
  await act(() => view.result.current.startListening());
  expect(view.result.current.error).toContain('暂不可用');
  expect(mocks.captures).toHaveLength(0);
});
it('pins the selected model for the capture and does not fetch while typing', async () => {
  const view = renderHook(() => useStreamingSpeechInput({ binding, onTranscriptChange: vi.fn() }));
  view.rerender();
  expect(mocks.models).not.toHaveBeenCalled();
  await act(() => view.result.current.startListening());
  localStorage.setItem('test-default-speech', 'next-model');
  view.rerender();
  expect(mocks.modelIds).toEqual(['speech-model']);
});

it('ignores a cancelled catalog read when a later dictation starts', async () => {
  let resolveOld!: (models: unknown[]) => void;
  mocks.models.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      })
  );
  const view = renderHook(() => useStreamingSpeechInput({ binding, onTranscriptChange: vi.fn() }));
  let oldStart!: Promise<void>;
  act(() => {
    oldStart = view.result.current.startListening();
  });
  act(() => view.result.current.stopListening());
  await act(() => view.result.current.startListening());
  await act(async () => {
    resolveOld([]);
    await oldStart;
  });
  expect(mocks.captures).toHaveLength(1);
  expect(view.result.current.status).toBe('listening');
  expect(view.result.current.error).toBeUndefined();
});
