import type { SessionPreviewFrame } from '@keeco/contracts';
import type { SessionPreviewHub } from '@keeco/plugins/sessions';

type Tail = {
  seq: number;
  droppedThrough: number;
  bytes: number;
  touched: number;
  frames: { seq: number; frame: SessionPreviewFrame; bytes: number }[];
  dispose(): void;
};

/** Bounded, transient delivery for transports that cannot hold an SSE socket.
 * No task facts are written here; every read still applies current visibility. */
export class SessionPreviewPoll {
  private readonly tails = new Map<string, Tail>();
  private readonly timer: ReturnType<typeof setInterval>;
  constructor(private readonly hub: SessionPreviewHub) {
    this.timer = setInterval(() => {
      for (const [id, tail] of this.tails) if (Date.now() - tail.touched > 120_000) this.remove(id);
    }, 30_000);
    this.timer.unref?.();
  }
  private remove(id: string) {
    this.tails.get(id)?.dispose();
    this.tails.delete(id);
  }
  capture(sessionId: string) {
    const known = this.tails.get(sessionId);
    if (known) {
      known.touched = Date.now();
      this.tails.delete(sessionId);
      this.tails.set(sessionId, known);
      return known;
    }
    if (this.tails.size >= 128) this.remove(this.tails.keys().next().value!);
    const tail: Tail = {
      seq: 0,
      droppedThrough: 0,
      bytes: 0,
      touched: Date.now(),
      frames: [],
      dispose: () => {}
    };
    tail.dispose = this.hub.subscribe(sessionId, (frame) => {
      const bytes = Buffer.byteLength(JSON.stringify(frame));
      tail.frames.push({ seq: ++tail.seq, frame, bytes });
      tail.bytes += bytes;
      while (tail.frames.length > 256 || tail.bytes > 256 * 1024) {
        const removed = tail.frames.shift()!;
        tail.bytes -= removed.bytes;
        tail.droppedThrough = removed.seq;
      }
    });
    this.tails.set(sessionId, tail);
    return tail;
  }
  async read(
    sessionId: string,
    after: number,
    budget: number,
    allowed: (frame: SessionPreviewFrame) => Promise<boolean>,
    fromHead = false
  ) {
    const tail = this.capture(sessionId);
    if (fromHead) after = tail.seq;
    const reset = after > tail.seq;
    let nextPreviewSeq = reset ? 0 : after;
    const previews: { seq: number; frame: SessionPreviewFrame }[] = [];
    const pending = fromHead
      ? this.hub.currentModelStatuses(sessionId).map((frame) => ({
          seq: after,
          frame,
          bytes: Buffer.byteLength(JSON.stringify(frame))
        }))
      : tail.frames.filter((entry) => entry.seq > nextPreviewSeq);
    let consumed = 0;
    let bytes = 0;
    for (const entry of pending) {
      if (await allowed(entry.frame)) {
        if (previews.length >= 24 || bytes + entry.bytes + 64 > budget) break;
        previews.push({ seq: entry.seq, frame: entry.frame });
        bytes += entry.bytes + 64;
      }
      // An unauthorized frame is deliberately consumed, never returned.
      nextPreviewSeq = entry.seq;
      consumed++;
    }
    return {
      previews,
      nextPreviewSeq,
      previewPending: consumed < pending.length,
      previewsTruncated: reset || after < tail.droppedThrough
    };
  }
  close() {
    clearInterval(this.timer);
    for (const id of this.tails.keys()) this.remove(id);
  }
}
