/**
 * Live-frame channel state.
 *
 * Frames are BOUNDED binary payloads produced by the frame SOURCE — the
 * runner that owns the browser (its CDP session), never a viewer. The ring
 * keeps only the newest few frames per resource: consumers ack, and a
 * consumer that falls behind gets frame DROPS (keep-latest), never an
 * unbounded queue. The frame sequence doubles as the reconnect cursor: a
 * viewer resuming with an old cursor gets the newest frame plus a
 * missed-frames marker, not a replay backlog.
 *
 * Frame `revision` is the VIEW revision: it moves on zoom, scroll offset,
 * tab switch — anything that changes what the pixels mean. The coordinate
 * `transformRevision` moves only when the pixel→logical mapping
 * changes (resize/rotation/DPI); quoting a stale one in an action is the
 * input layer's refusal, not this module's.
 */

import type { CoordinateTransform } from '@keeco/interaction-contracts';

/** Frames kept per resource (newest-first ring). */
export const FRAME_RING_MAX = 8;

export interface ScreenFrame {
  /** Monotonic frame sequence — also the resume cursor token. */
  readonly frameId: number;
  /** View revision at capture (zoom/scroll/tab move it). */
  readonly revision: number;
  readonly frameRef: string;
  readonly mimeType: 'image/jpeg' | 'image/png';
  readonly byteSize: number;
  /** Bytes stay with the source; viewers get this opaque reference. */
  readonly dataRef: string;
  readonly transform: CoordinateTransform;
  readonly capturedAt: string;
}

export interface FrameSnapshot {
  readonly frame: ScreenFrame;
  /** Frames the resumed consumer missed (bounded by ring size). */
  readonly missed: number;
}

/**
 * Per-resource frame ring. Single-writer (the frame source), many readers.
 * `undefined` dataRef frames are never ingested — a frame without bytes is
 * not a frame.
 */
export class FrameRing {
  private sequence = 0;
  private readonly frames: ScreenFrame[] = [];
  private readonly pixels = new WeakMap<ScreenFrame, Uint8Array>();

  constructor(readonly max = FRAME_RING_MAX) {}

  /** Ingest one frame from the source; returns its sequence id. */
  ingest(frame: Omit<ScreenFrame, 'frameId'>, pixels?: Uint8Array): number {
    if (typeof frame.dataRef !== 'string' || frame.dataRef.length === 0)
      throw new Error('不含字节的帧不是有效帧');
    this.sequence += 1;
    const entry: ScreenFrame = { ...frame, frameId: this.sequence };
    if (pixels) this.pixels.set(entry, pixels);
    this.frames.unshift(entry);
    if (this.frames.length > this.max) this.frames.length = this.max;
    return entry.frameId;
  }

  latest(): ScreenFrame | null {
    return this.frames[0] ?? null;
  }

  hasDataRef(dataRef: string): boolean {
    return this.frames.some((frame) => frame.dataRef === dataRef);
  }

  /** Available only while this resource still serves the frame. */
  livePixels(dataRef: string): { bytes: Uint8Array; mimeType: string } | undefined {
    const frame = this.frames.find((item) => item.dataRef === dataRef);
    const bytes = frame && this.pixels.get(frame);
    return frame && bytes ? { bytes, mimeType: frame.mimeType } : undefined;
  }

  clear(): void {
    this.frames.length = 0;
  }

  /** Resume: newest frame plus how many the cursor missed (0 when current). */
  resume(cursor: number | null): FrameSnapshot | null {
    const latest = this.latest();
    if (!latest) return null;
    if (cursor === null) return { frame: latest, missed: this.frames.length - 1 };
    const missed = Math.max(0, latest.frameId - cursor - 1);
    return { frame: latest, missed: Math.min(missed, this.frames.length) };
  }

  /** Frame at/before a cursor for ack bookkeeping (null when evicted). */
  atOrBefore(cursor: number): ScreenFrame | null {
    return this.frames.find((frame) => frame.frameId <= cursor) ?? null;
  }

  size(): number {
    return this.frames.length;
  }
}

/**
 * Per-subscriber credit ledger (§12.1 ack/backpressure). A subscriber starts
 * with `initialCredit` unacked frames allowed; at zero credit new frames are
 * withheld (the subscriber is "lagging") until it acks — then it receives
 * the newest frame directly, skipping the backlog.
 */
export class SubscriberCredit {
  private credit: number;
  private lastAckedFrame = 0;

  constructor(readonly initialCredit = 4) {
    this.credit = initialCredit;
  }

  /** Would this frame be delivered? Consumes one credit when yes. */
  offer(frameId: number): boolean {
    if (this.credit <= 0) return false;
    this.credit -= 1;
    this.lastOffered = frameId;
    return true;
  }

  private lastOffered = 0;

  /** Ack frees credit; returns the resume snapshot semantics (skip to newest). */
  ack(upToFrameId: number): void {
    this.credit = this.initialCredit;
    this.lastAckedFrame = Math.max(this.lastAckedFrame, upToFrameId);
  }

  lagging(): boolean {
    return this.credit <= 0;
  }

  lastAck(): number {
    return this.lastAckedFrame;
  }

  /** Last frame id offered to this subscriber (0 when none). */
  lastOfferedFrame(): number {
    return this.lastOffered;
  }
}
