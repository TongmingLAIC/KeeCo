import { readHostBridge } from '@keeco/shared/host/hostBridge';

/** Owned input shared by the meeting recorder and streaming recognizer. */
export interface SpeechAudioSource {
  stream: MediaStream;
  tracks: MediaStreamTrack[];
  context?: AudioContext;
  readonly revoked?: AbortSignal;
  /** Who was heard since the last call. Only a source with separate inputs can tell. */
  takeSpeaker?(): 'me' | 'others' | undefined;
  dispose(): void;
}

/**
 * Attributes a sentence to the input that was active while it was spoken, at no
 * recognition cost. System audio wins: loudspeakers echo into the microphone, while
 * the user's own voice never reaches the system track.
 */
export class SpeakerActivity {
  private system = 0;
  private microphone = 0;
  sample(systemLevel: number, microphoneLevel: number) {
    if (systemLevel > 0.003) this.system++;
    else if (microphoneLevel > 0.012) this.microphone++;
  }
  take(): 'me' | 'others' | undefined {
    const speaker =
      !this.system && !this.microphone
        ? undefined
        : this.system >= this.microphone
          ? ('others' as const)
          : ('me' as const);
    this.system = this.microphone = 0;
    return speaker;
  }
}

/** Call directly from the user's click, before awaiting server requests. */
export async function acquireSpeechAudio(
  signal: AbortSignal,
  source: 'microphone' | 'system-and-microphone' = 'system-and-microphone'
): Promise<SpeechAudioSource> {
  const streams: MediaStream[] = [];
  const nodes: AudioNode[] = [];
  let context: AudioContext | undefined;
  const revocation = new AbortController();
  let unsubscribe: (() => void) | undefined;
  let disposed = false;
  let cancelPending: (() => void) | undefined;
  let sampling: ReturnType<typeof setInterval> | undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unsubscribe?.();
    clearInterval(sampling);
    cancelPending?.();
    signal.removeEventListener('abort', dispose);
    for (const stream of streams) stream.getTracks().forEach((track) => track.stop());
    for (const node of nodes) {
      try {
        node.disconnect();
      } catch {
        /* A browser teardown may already have disconnected it. */
      }
    }
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
  };
  const adopt = (stream: MediaStream) => {
    if (disposed || signal.aborted) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('录音启动已取消');
    }
    streams.push(stream);
    return stream;
  };
  const waitFor = async <T>(
    request: Promise<T>,
    message = '等待音频授权超时，请完成系统授权后重试'
  ) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      cancelPending = () => reject(new Error('录音启动已取消'));
      timeout = setTimeout(() => {
        reject(new Error(message));
        dispose();
      }, 60_000);
    });
    try {
      return await Promise.race([request, cancelled]);
    } finally {
      clearTimeout(timeout);
      cancelPending = undefined;
    }
  };
  signal.addEventListener('abort', dispose, { once: true });
  try {
    if (signal.aborted) throw new Error('录音启动已取消');
    let display: MediaStream | undefined;
    if (source === 'system-and-microphone') {
      const host = readHostBridge();
      if (!host) throw new Error('当前客户端不支持系统声音录制');
      unsubscribe = host.onStatus((status) => {
        if (disposed || status.capabilities.systemAudioCapture === true) return;
        // MediaStreamTrack.stop() does not fire "ended" on an application-owned track.
        revocation.abort();
        dispose();
      });
      try {
        // Chromium requires video for display capture. The trusted host grants
        // only its own window; video is discarded immediately and never recorded.
        display = await waitFor(
          navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).then(adopt)
        );
      } catch (cause) {
        if (signal.aborted) throw new Error('录音启动已取消', { cause });
        if (cause instanceof Error && cause.message.includes('授权超时')) throw cause;
        throw new Error('无法采集系统声音，请检查系统音频录制权限后重试', { cause });
      }
      if (!display) throw new Error('未取得系统音轨，请检查系统音频录制权限后重试');
      for (const track of display.getVideoTracks()) {
        track.stop();
        display.removeTrack(track);
      }
      if (!display.getAudioTracks().some((track) => track.readyState === 'live'))
        throw new Error('未取得系统音轨，请检查系统音频录制权限后重试');
    }
    let microphone: MediaStream;
    try {
      // Adopt even late grants so cancelled/timed-out requests release their tracks.
      microphone = await waitFor(navigator.mediaDevices.getUserMedia({ audio: true }).then(adopt));
    } catch (cause) {
      if (signal.aborted) throw new Error('录音启动已取消', { cause });
      if (cause instanceof Error && cause.message.includes('授权超时')) throw cause;
      throw new Error('无法采集麦克风，请检查系统麦克风权限后重试', { cause });
    }
    const inputs = display ? [display, microphone] : [microphone];
    const tracks = inputs.flatMap((input) => input.getAudioTracks());
    if (!microphone.getAudioTracks().length || tracks.some((track) => track.readyState !== 'live'))
      throw new Error('音频设备已断开，请检查后重试');
    if (!display) return { stream: microphone, tracks, dispose };
    context = new AudioContext();
    const destination = context.createMediaStreamDestination();
    streams.push(destination.stream);
    nodes.push(destination);
    const meters = inputs.map((stream) => {
      const source = context!.createMediaStreamSource(stream);
      const gain = context!.createGain();
      gain.gain.value = 1 / inputs.length;
      source.connect(gain).connect(destination);
      const analyser = context!.createAnalyser();
      source.connect(analyser);
      nodes.push(source, gain, analyser);
      const samples = new Float32Array(analyser.fftSize);
      return () => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        return Math.sqrt(sum / samples.length);
      };
    });
    const activity = new SpeakerActivity();
    sampling = setInterval(() => activity.sample(meters[0]!(), meters[1]!()), 100);
    await waitFor(context.resume(), '音频设备启动超时，请检查设备后重试');
    if (disposed || signal.aborted) throw new Error('录音启动已取消');
    return {
      stream: destination.stream,
      tracks,
      context,
      revoked: revocation.signal,
      takeSpeaker: () => activity.take(),
      dispose
    };
  } catch (cause) {
    dispose();
    if (revocation.signal.aborted) throw new Error('系统声音已停用，请重新开始录制。', { cause });
    throw cause;
  }
}

export { acquireSpeechAudio as acquireMeetingAudio };
