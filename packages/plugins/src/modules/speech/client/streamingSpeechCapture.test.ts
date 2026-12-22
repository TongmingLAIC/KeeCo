import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const asr = vi.hoisted(() => ({
  instances: [] as Array<{
    emit: (event: unknown) => void;
    modelId?: string;
    open: ReturnType<typeof vi.fn>;
    sendAudio: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }>
}));

class SpeechStreamMock {
  open = vi.fn().mockResolvedValue(undefined);
  sendAudio = vi.fn();
  close = vi.fn();
  stop = vi.fn(() => {
    this.emit({ type: 'final', text: '最终文本' });
    this.emit({ type: 'ended' });
  });

  constructor(
    private readonly listener: (event: unknown) => void,
    readonly modelId?: string
  ) {
    asr.instances.push(this);
  }

  emit(event: unknown) {
    this.listener(event);
  }
}

import {
  StreamingSpeechCapture as Capture,
  streamingSpeechCaptureSupported,
  type StreamingSpeechCaptureHandlers,
  type StreamingSpeechCaptureOptions
} from './streamingSpeechCapture';

class StreamingSpeechCapture extends Capture {
  constructor(
    handlers: StreamingSpeechCaptureHandlers,
    options: Omit<StreamingSpeechCaptureOptions, 'createSpeechClient'> = {}
  ) {
    super(handlers, {
      ...options,
      createSpeechClient: (listener, modelId) =>
        new SpeechStreamMock(listener as (event: unknown) => void, modelId)
    });
  }
}

class GraphNode {
  connects: unknown[] = [];
  disconnect = vi.fn();

  connect(target: unknown) {
    this.connects.push(target);
    return target;
  }
}

class FakeWorkletNode extends GraphNode {
  static instances: FakeWorkletNode[] = [];
  port = {
    onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
    postMessage: vi.fn((message: unknown) => {
      if (message && typeof message === 'object' && 'type' in message && message.type === 'flush') {
        queueMicrotask(() =>
          this.port.onmessage?.({ data: { type: 'flushed' } } as MessageEvent<unknown>)
        );
      }
    })
  };

  constructor() {
    super();
    FakeWorkletNode.instances.push(this);
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state: AudioContextState = 'running';
  onstatechange: (() => void) | null = null;
  destination = new GraphNode() as unknown as AudioDestinationNode;
  source = new GraphNode();
  gain = Object.assign(new GraphNode(), { gain: { value: 1 } });
  audioWorklet = {
    addModule: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined)
  };
  close = vi.fn().mockResolvedValue(undefined);
  resume = vi.fn().mockResolvedValue(undefined);

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  input: MediaStream | undefined;
  createMediaStreamSource(stream: MediaStream) {
    this.input = stream;
    return this.source as unknown as MediaStreamAudioSourceNode;
  }

  createGain() {
    return this.gain as unknown as GainNode;
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = vi.fn(() => true);
  state: RecordingState = 'inactive';
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  private readonly listeners = new Map<string, Array<EventListenerOrEventListenerObject>>();

  constructor(readonly stream: MediaStream) {
    FakeMediaRecorder.instances.push(this);
  }

  start() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    for (const listener of this.listeners.get('stop') ?? []) {
      if (typeof listener === 'function') listener(new Event('stop'));
      else listener.handleEvent(new Event('stop'));
    }
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emitData(data: Blob) {
    this.ondataavailable?.({ data } as BlobEvent);
  }
}

describe('StreamingSpeechCapture', () => {
  const track = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() });

  beforeEach(() => {
    asr.instances = [];
    FakeWorkletNode.instances = [];
    FakeAudioContext.instances = [];
    FakeMediaRecorder.instances = [];
    track.stop.mockClear();
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockResolvedValue({ getAudioTracks: () => [track], getTracks: () => [track] })
      }
    });
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['ended', 'suspended', 'revoked'])(
    'uses one prepared mix for ASR and recording and detects source %s',
    async (failure) => {
      vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
      const input = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() });
      const mixer = Object.assign(new EventTarget(), { state: 'running' });
      const revocation = new AbortController();
      const stream = {
        getAudioTracks: () => [track],
        getTracks: () => [track]
      } as unknown as MediaStream;
      const dispose = vi.fn();
      const onError = vi.fn();
      const capture = new StreamingSpeechCapture(
        { onFinal: vi.fn(), onPartial: vi.fn(), onError },
        {
          recordAudio: true,
          preparedAudio: {
            stream,
            tracks: [input as unknown as MediaStreamTrack],
            context: mixer as unknown as AudioContext,
            revoked: revocation.signal,
            dispose
          }
        }
      );
      await capture.start();
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
      expect(FakeMediaRecorder.instances).toHaveLength(1);
      expect(FakeMediaRecorder.instances[0]!.stream).toBe(stream);
      expect(FakeAudioContext.instances[0]!.input).toBe(stream);
      if (failure === 'ended') input.dispatchEvent(new Event('ended'));
      else if (failure === 'revoked') revocation.abort();
      else {
        mixer.state = 'suspended';
        mixer.dispatchEvent(new Event('statechange'));
      }
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining(failure === 'revoked' ? '系统声音已停用' : '音频设备已断开')
      );
      expect(dispose).toHaveBeenCalledOnce();
      expect((await capture.stop()).interruption).toBe('device');
    }
  );

  it('releases the dictation microphone if the server ends before the user stops', async () => {
    const onError = vi.fn();
    const capture = new StreamingSpeechCapture({ onFinal: vi.fn(), onPartial: vi.fn(), onError });
    await capture.start();
    asr.instances[0]!.emit({ type: 'ended' });
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('语音服务已结束连接，请重新开始录音。');
  });

  it('reports desktop OS permissions and closes ASR when microphone access is denied', async () => {
    vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
      new DOMException('Permission denied', 'NotAllowedError')
    );
    const capture = new StreamingSpeechCapture({
      onFinal: vi.fn(),
      onPartial: vi.fn(),
      onError: vi.fn()
    });
    await expect(capture.start()).rejects.toThrow('系统设置的隐私权限中允许 KeeCo');
    expect(asr.instances[0]!.close).toHaveBeenCalled();
  });

  it('shares the post-permission clock and ignores text received before microphone capture', async () => {
    let allow!: (stream: MediaStream) => void;
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          allow = resolve;
        })
    );
    const onFinal = vi.fn();
    const capture = new StreamingSpeechCapture({ onFinal, onPartial: vi.fn(), onError: vi.fn() });
    const starting = capture.start();
    await vi.waitFor(() => expect(allow).toBeTypeOf('function'));
    expect(capture.startedAtPerformance).toBeNull();
    asr.instances[0]!.emit({ type: 'final', text: '采集前' });
    expect(onFinal).not.toHaveBeenCalled();
    const before = performance.now();
    allow({ getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream);
    await starting;
    expect(capture.startedAtPerformance).toBeGreaterThanOrEqual(before);
    asr.instances[0]!.emit({ type: 'final', text: '采集后' });
    expect(onFinal).toHaveBeenCalledWith('采集后');
    await capture.stop();
  });

  it('refuses transcript-only meeting capture when the recorder is unavailable and releases the microphone', async () => {
    vi.stubGlobal('MediaRecorder', undefined);
    const capture = new StreamingSpeechCapture(
      { onFinal: vi.fn(), onPartial: vi.fn(), onError: vi.fn() },
      { requireAudio: true }
    );
    await expect(capture.start()).rejects.toThrow('无法保存原始录音');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(asr.instances[0]!.close).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  it('reports recorder initialization failure instead of silently recording only text', async () => {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.spyOn(FakeMediaRecorder.prototype, 'start').mockImplementationOnce(() => {
      throw new Error('encoder failed');
    });
    const capture = new StreamingSpeechCapture(
      { onFinal: vi.fn(), onPartial: vi.fn(), onError: vi.fn() },
      { requireAudio: true }
    );
    await expect(capture.start()).rejects.toThrow('无法启动原始录音保存');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(asr.instances[0]!.close).toHaveBeenCalledOnce();
  });

  it('connects the microphone source, streams PCM frames, and keeps final text through stop', async () => {
    const onFinal = vi.fn();
    const onPartial = vi.fn();
    const capture = new StreamingSpeechCapture({
      onFinal,
      onPartial,
      onError: vi.fn()
    });

    expect(streamingSpeechCaptureSupported()).toBe(true);
    await capture.start();
    const context = FakeAudioContext.instances[0]!;
    const worklet = FakeWorkletNode.instances[0]!;
    const moduleURL = new URL(
      context.audioWorklet.addModule.mock.calls[0]![0],
      window.location.href
    );
    expect(moduleURL.protocol).toBe(window.location.protocol);
    expect(moduleURL.origin).toBe(window.location.origin);
    expect(context.source.connects[0]).toBe(worklet);
    expect(worklet.connects[0]).toBe(context.gain);

    const frame = new Int16Array([1, -2, 3]);
    worklet.port.onmessage?.({ data: frame } as MessageEvent<Int16Array>);
    expect(asr.instances[0]!.sendAudio).toHaveBeenCalledWith(frame);
    asr.instances[0]!.emit({ type: 'partial', text: '临时' });
    expect(onPartial).toHaveBeenCalledWith('临时');

    await expect(capture.stop()).resolves.toEqual({
      audioBlob: null,
      audioLimitExceeded: false
    });
    expect(onFinal).toHaveBeenCalledWith('最终文本');
    expect(asr.instances[0]!.stop).toHaveBeenCalledTimes(1);
    expect(asr.instances[0]!.close).toHaveBeenCalledTimes(1);
    expect(worklet.port.postMessage).toHaveBeenCalledWith({ type: 'flush' });
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps delayed final results when stop is requested again after microphone teardown', async () => {
    const onFinal = vi.fn();
    const capture = new StreamingSpeechCapture({ onFinal, onPartial: vi.fn(), onError: vi.fn() });
    await capture.start();
    const client = asr.instances[0]!;
    client.stop.mockImplementation(() => undefined);
    const first = capture.stop();
    await vi.waitFor(() => expect(client.stop).toHaveBeenCalledOnce());
    expect(track.stop).toHaveBeenCalledOnce();
    expect(capture.stop()).toBe(first);
    client.emit({ type: 'final', text: '延迟返回的最终文字' });
    client.emit({ type: 'ended' });
    await first;
    expect(onFinal).toHaveBeenCalledWith('延迟返回的最终文字');
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('retains recorded audio when the upstream connection fails', async () => {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    const onError = vi.fn();
    const capture = new StreamingSpeechCapture(
      { onFinal: vi.fn(), onPartial: vi.fn(), onError },
      { recordAudio: true }
    );
    await capture.start();
    FakeMediaRecorder.instances[0]!.emitData(new Blob(['recorded']));
    asr.instances[0]!.emit({ type: 'error', message: '上游断开' });
    expect(onError).toHaveBeenCalledWith('上游断开');
    const result = await capture.stop();
    expect(result.audioBlob?.size).toBe(8);
    expect(result.interruption).toBe('speech');
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it.each(['track-ended', 'context-suspended'] as const)(
    'stops phantom recording and preserves audio after %s',
    async (failure) => {
      vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
      const onError = vi.fn();
      const capture = new StreamingSpeechCapture(
        { onFinal: vi.fn(), onPartial: vi.fn(), onError },
        { recordAudio: true }
      );
      await capture.start();
      FakeMediaRecorder.instances[0]!.emitData(new Blob(['original']));
      const context = FakeAudioContext.instances[0]!;
      if (failure === 'track-ended') track.dispatchEvent(new Event('ended'));
      else {
        context.state = 'suspended';
        context.onstatechange?.();
      }
      const result = await capture.stop();
      expect(result.interruption).toBe('device');
      expect(result.audioBlob?.size).toBe(8);
      expect(track.stop).toHaveBeenCalledOnce();
      expect(context.onstatechange).toBeNull();
      track.dispatchEvent(new Event('ended'));
      expect(onError).toHaveBeenCalledOnce();
    }
  );

  it('distinguishes a missing ASR tail from an ordinary completed recording', async () => {
    vi.useFakeTimers();
    try {
      const capture = new StreamingSpeechCapture({
        onFinal: vi.fn(),
        onPartial: vi.fn(),
        onError: vi.fn()
      });
      await capture.start();
      asr.instances[0]!.stop.mockImplementation(() => undefined);
      const stopped = capture.stop();
      await vi.advanceTimersByTimeAsync(16000);
      expect((await stopped).interruption).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('notifies a meeting before reaching the recording limit so it can save the segment', async () => {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    const onRecordingLimit = vi.fn();
    const capture = new StreamingSpeechCapture(
      { onFinal: vi.fn(), onPartial: vi.fn(), onError: vi.fn(), onRecordingLimit },
      { recordAudio: true, maxRecordingBytes: 10 }
    );
    await capture.start();
    FakeMediaRecorder.instances[0]!.emitData(new Blob(['123456789']));
    expect(onRecordingLimit).toHaveBeenCalledOnce();
    const result = await capture.stop();
    expect(result.audioBlob?.size).toBe(9);
    expect(result.audioLimitExceeded).toBe(false);
  });

  it('reconnects meeting speech without stopping its recorder, buffers PCM and ignores old events', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    const onFinal = vi.fn(),
      onError = vi.fn(),
      onSpeechStatus = vi.fn();
    const capture = new StreamingSpeechCapture(
      { onFinal, onError, onSpeechStatus, onPartial: vi.fn() },
      { recordAudio: true, reconnectSpeech: true, asrModelId: 'plugin-selected-model' }
    );
    try {
      await capture.start();
      const first = asr.instances[0]!;
      expect(first.modelId).toBe('plugin-selected-model');
      first.emit({ type: 'error', message: 'offline', retryable: true });
      FakeMediaRecorder.instances[0]!.emitData(new Blob(['continuous audio']));
      const frame = new Int16Array([5, 6]);
      FakeWorkletNode.instances[0]!.port.onmessage?.({ data: frame } as MessageEvent);
      expect(track.stop).not.toHaveBeenCalled();
      expect(FakeMediaRecorder.instances[0]!.state).toBe('recording');
      await vi.advanceTimersByTimeAsync(1000);
      expect(asr.instances).toHaveLength(2);
      expect(asr.instances[1]!.modelId).toBe('plugin-selected-model');
      expect(asr.instances[1]!.sendAudio).toHaveBeenCalledWith(frame.buffer);
      first.emit({ type: 'final', text: 'stale' });
      asr.instances[1]!.emit({ type: 'final', text: 'recovered' });
      expect(onFinal).toHaveBeenCalledExactlyOnceWith('recovered');
      expect(onError).not.toHaveBeenCalled();
      expect(onSpeechStatus).toHaveBeenLastCalledWith('转写已恢复，中断处请核对原始录音。');
      expect((await capture.stop()).audioBlob?.size).toBe(16);
    } finally {
      await capture.cancel();
      vi.useRealTimers();
    }
  });

  it('stops recovery on permission failure and cancels a pending reconnect on stop', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    const onError = vi.fn();
    const capture = new StreamingSpeechCapture(
      { onFinal: vi.fn(), onPartial: vi.fn(), onError },
      { recordAudio: true, reconnectSpeech: true }
    );
    try {
      await capture.start();
      asr.instances[0]!.emit({ type: 'error', message: '权限失效' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(asr.instances).toHaveLength(1);
      expect(onError).toHaveBeenCalledWith('权限失效');
      await capture.cancel();
      await capture.start();
      asr.instances[1]!.emit({ type: 'error', message: 'offline', retryable: true });
      await capture.stop();
      await vi.advanceTimersByTimeAsync(20000);
      expect(asr.instances).toHaveLength(2);
    } finally {
      await capture.cancel();
      vi.useRealTimers();
    }
  });

  it('bounds the optional local recording without interrupting ASR capture', async () => {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    const capture = new StreamingSpeechCapture(
      { onFinal: vi.fn(), onPartial: vi.fn(), onError: vi.fn() },
      { recordAudio: true, maxRecordingBytes: 4 }
    );

    await capture.start();
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emitData(new Blob(['1234']));
    recorder.emitData(new Blob(['5']));
    expect(recorder.state).toBe('inactive');

    await expect(capture.stop()).resolves.toEqual({
      audioBlob: null,
      audioLimitExceeded: true
    });
    expect(asr.instances[0]!.stop).toHaveBeenCalledTimes(1);
  });
});
