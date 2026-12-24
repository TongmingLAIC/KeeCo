import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const speech = vi.hoisted(() => ({
  wait: undefined as Promise<void> | undefined,
  instances: [] as Array<{
    handlers: {
      onFinal(text: string): void;
      onPartial(text: string): void;
      onError(message: string): void;
      onEnded?(): void;
    };
  }>
}));

vi.mock('@keeco/shared/pluginUI/meetingSpeech', () => ({
  meetingSpeech: {
    speechServices: { createStream: vi.fn() },
    streamingSpeechCaptureSupported: () => true,
    StreamingSpeechCapture: class StreamingSpeechCaptureMock {
      startedAtPerformance: number | null = null;
      constructor(
        readonly handlers: {
          onFinal(text: string): void;
          onPartial(text: string): void;
          onError(message: string): void;
          onEnded?(): void;
        }
      ) {
        speech.instances.push(this);
      }

      start = vi.fn(async () => {
        await speech.wait;
        this.startedAtPerformance = performance.now();
      });
      stop = vi.fn(async () => {
        this.handlers.onFinal('收尾结论');
        this.handlers.onEnded?.();
        return { audioBlob: null, audioLimitExceeded: false };
      });
      cancel = vi.fn();
    }
  }
}));

import {
  MeetingTranscriptionController,
  formatMeetingClock,
  type MeetingTranscriptionSnapshot
} from './transcription';

describe('MeetingTranscriptionController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T10:00:00Z'));
    speech.instances = [];
    speech.wait = undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('flushes only stable ASR finals and retains the final stop tail', async () => {
    const snapshots: MeetingTranscriptionSnapshot[] = [];
    const onFlush = vi.fn();
    const controller = new MeetingTranscriptionController({
      onSnapshot: (snapshot) => snapshots.push(snapshot),
      onFlush,
      onError: vi.fn()
    });
    await controller.start();
    const capture = speech.instances[0]!;
    capture.handlers.onPartial('尚未稳定');
    expect(controller.snapshot.interimText).toBe('尚未稳定');
    expect(onFlush).not.toHaveBeenCalled();

    capture.handlers.onFinal('第一段稳定转写');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush.mock.calls[0]![0]).toBe('第一段稳定转写');

    // Local flushing is not the same as durable backend delivery.
    expect(controller.snapshot.charCount).toBe(0);
    controller.acknowledge('第一段稳定转写'.length);
    expect(controller.snapshot.charCount).toBe('第一段稳定转写'.length);

    capture.handlers.onFinal('最后一段');
    const result = await controller.stop();
    expect(result.remainingText).toBe('最后一段收尾结论');
    expect(result.audioBlob).toBeNull();
    expect(result.audioLimitExceeded).toBe(false);
    expect(controller.snapshot.phase).toBe('idle');
    expect(snapshots.some((snapshot) => snapshot.phase === 'stopping')).toBe(true);
  });

  it('formats meeting durations without dropping hours', () => {
    expect(formatMeetingClock(65_000)).toBe('01:05');
    expect(formatMeetingClock(3_665_000)).toBe('01:01:05');
  });

  it('excludes microphone permission wait from transcript and recording clocks', async () => {
    let allow!: () => void;
    speech.wait = new Promise((resolve) => {
      allow = resolve;
    });
    const onStable = vi.fn();
    const controller = new MeetingTranscriptionController({
      onSnapshot: vi.fn(),
      onFlush: vi.fn(),
      onError: vi.fn(),
      onStable
    });
    const starting = controller.start();
    await vi.advanceTimersByTimeAsync(30000);
    expect(controller.snapshot.startedAt).toBeNull();
    speech.instances[0]!.handlers.onFinal('开始采集前的无关结果');
    expect(onStable).not.toHaveBeenCalled();
    allow();
    await starting;
    expect(controller.snapshot.startedAt).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(2000);
    speech.instances[0]!.handlers.onFinal('授权后两秒收到的转写');
    expect(onStable).toHaveBeenCalledWith('授权后两秒收到的转写', 2000);
    expect((await controller.stop()).elapsedMs).toBe(2000);
  });

  it('delivers stable sentences immediately and shares repeated stop completion', async () => {
    const onStable = vi.fn();
    const controller = new MeetingTranscriptionController({
      onSnapshot: vi.fn(),
      onFlush: vi.fn(),
      onError: vi.fn(),
      onStable
    });
    await controller.start();
    speech.instances[0]!.handlers.onPartial('未确认');
    expect(onStable).not.toHaveBeenCalled();
    speech.instances[0]!.handlers.onFinal('已确认');
    expect(onStable).toHaveBeenCalledWith('已确认', expect.any(Number));
    const first = controller.stop();
    expect(controller.stop()).toBe(first);
    expect((await first).remainingText).toBe('已确认收尾结论');
    expect(onStable).toHaveBeenLastCalledWith('收尾结论', expect.any(Number));
  });

  it('flushes stable text and closes the recorder after an ASR failure', async () => {
    const onFlush = vi.fn();
    const onClosed = vi.fn();
    const onError = vi.fn();
    const onInterrupted = vi.fn();
    const controller = new MeetingTranscriptionController({
      onSnapshot: vi.fn(),
      onFlush,
      onError,
      onInterrupted,
      onClosed
    });
    await controller.start();
    const capture = speech.instances[0]!;
    capture.handlers.onFinal('故障前稳定文本');
    capture.handlers.onError('连接中断');
    await vi.advanceTimersByTimeAsync(0);

    expect(onFlush).toHaveBeenCalledWith('故障前稳定文本', expect.any(Number));
    expect(onError).toHaveBeenCalledWith('连接中断');
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onInterrupted).toHaveBeenCalledWith(expect.objectContaining({ interruption: 'speech' }));
    expect(controller.snapshot.phase).toBe('idle');
  });
});
