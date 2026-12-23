import { audioRecordingMimeType } from '@keeco/components/advanced/audioRecordingFormat';

import type { AudioCheckpoint } from '@keeco/shared/pluginUI/speechCapture';
export type { AudioCheckpoint };
/** Each segment is independently playable. Rotation never restarts the ASR graph. */
export class SegmentedAudioRecorder {
  private current: MediaRecorder | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<void> = Promise.resolve();
  private queued = new Map<number, { value: AudioCheckpoint }>();
  private closes: Promise<void>[] = [];
  private halts = new Map<MediaRecorder, () => void>();
  private origin = 0;
  private sequence = 0;
  private stopped = false;
  private failed = false;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly stream: MediaStream,
    private readonly checkpoint: (value: AudioCheckpoint) => Promise<void>,
    private readonly onError: (message: string) => void,
    private readonly segmentMs = 60_000
  ) {}

  start(origin = performance.now()) {
    this.origin = origin;
    this.begin();
  }

  private begin() {
    const sequence = this.sequence++;
    const startMs = Math.round(performance.now() - this.origin);
    const mimeType = audioRecordingMimeType();
    if (!mimeType) throw new Error('当前浏览器不支持保存会议录音。');
    const recorder = new MediaRecorder(this.stream, { mimeType, audioBitsPerSecond: 96_000 });
    const chunks: Blob[] = [];
    let size = 0;
    let lastDataMs = startMs;
    let ended = false;
    let requestedStop = false;
    let stopTimeout: ReturnType<typeof setTimeout> | undefined;
    let resolveClose!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    this.closes.push(closed);
    void closed.then(() => {
      this.closes = this.closes.filter((item) => item !== closed);
    });
    const save = (complete: boolean) => {
      if (!chunks.length) return;
      const value = {
        sequence,
        startMs,
        endMs: lastDataMs,
        complete,
        blob: new Blob(chunks, { type: mimeType })
      };
      // Each checkpoint contains every byte received for this segment so far.
      // A newer queued snapshot supersedes the older one; replaying all growing
      // snapshots after a background stall can otherwise trip the backlog limit
      // even when only one segment needs saving. In-flight writes stay ordered.
      const queued = this.queued.get(sequence);
      if (queued) {
        queued.value = value;
        return;
      }
      const entry = { value };
      this.queued.set(sequence, entry);
      this.pending = this.pending
        .then(() => {
          this.queued.delete(sequence);
          return this.checkpoint(entry.value);
        })
        .catch(() => {
          if (!this.failed) {
            this.failed = true;
            this.onError('录音本机保存失败，已停止采集；请重试保存后再关闭页面。');
          }
        });
      if (this.queued.size > 8 && !this.failed) {
        this.failed = true;
        this.onError('本机录音保存过慢，已停止采集以保留待保存音频。');
      }
    };
    recorder.ondataavailable = (event) => {
      if (ended || event.data.size <= 0) return;
      chunks.push(event.data);
      lastDataMs = Math.round(performance.now() - this.origin);
      size += event.data.size;
      save(false);
      // A background timer can be delayed independently of recorder data events.
      // Check elapsed capture time here too, retaining the size limit as a backstop.
      if (
        (lastDataMs - startMs >= this.segmentMs || size > 4 * 1024 * 1024) &&
        recorder === this.current &&
        !this.stopped
      )
        this.rotate();
    };
    const close = () => {
      if (ended) return;
      if (!requestedStop && !this.stopped) {
        this.failed = true;
        this.onError('录音设备已停止，正在保留已有片段。');
      }
      ended = true;
      clearTimeout(stopTimeout);
      save(!this.failed);
      this.halts.delete(recorder);
      resolveClose();
    };
    recorder.addEventListener('stop', close, { once: true });
    this.halts.set(recorder, () => {
      if (ended || requestedStop) return;
      requestedStop = true;
      stopTimeout = setTimeout(() => {
        this.failed = true;
        this.onError('录音收尾超时，已保留可恢复部分，末尾可能缺失。');
        close();
      }, 5000);
      try {
        // An encoder error can set inactive before its final data/stop events.
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        this.failed = true;
        close();
      }
    });
    recorder.addEventListener(
      'error',
      () => {
        this.failed = true;
        save(false);
        this.onError('录音编码中断，已保存的片段可恢复；请检查设备后继续。');
        // Browsers should emit a final data/stop event after error; don't resolve
        // here and race that last chunk out of the final persistence barrier.
      },
      { once: true }
    );
    try {
      recorder.start(1_000);
    } catch (cause) {
      this.halts.delete(recorder);
      resolveClose();
      throw cause;
    }
    this.current = recorder;
    this.timer = setTimeout(() => this.rotate(), this.segmentMs);
  }

  private rotate() {
    if (this.stopped || !this.current) return;
    clearTimeout(this.timer);
    const previous = this.current;
    try {
      // Start the next encoder before stopping the old one; adjacent segments
      // may overlap slightly. Source times describe boundaries, not sample accuracy.
      this.begin();
      this.halts.get(previous)?.();
    } catch {
      this.failed = true;
      this.onError('无法继续保存录音，正在停止采集并保留已有片段。');
    }
  }

  stop(): Promise<void> {
    this.stopping ??= this.finish();
    return this.stopping;
  }

  private async finish() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.current = null;
    for (const halt of [...this.halts.values()]) halt();
    await Promise.all(this.closes);
    await this.pending;
  }
}
