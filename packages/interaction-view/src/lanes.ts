/**
 * Live-lane session state — the transport-neutral core
 * behind the WSS route.
 *
 * One ViewLaneSession serves ONE client connection for ONE account. It parses
 * the versioned wire messages from transport.ts, admits watching through the
 * ViewGateway (tickets come from the HTTP negotiation — this layer never
 * mints them), enforces ack/backpressure per subscriber and forwards control
 * input to the ControlChannel boundary. The API layer binds a session to a
 * socket; tests bind it to an array. Nothing here knows what a WebSocket is.
 *
 * Frame bytes never pass through this module: the frame SOURCE (the runner
 * owning the browser capture) ingests into the FrameHub, and viewers receive
 * opaque dataRefs plus metadata — the hub is the only place frames and
 * viewers meet, so the CDP session stays unreachable from any client.
 */

import {
  VIEW_WIRE_VERSION,
  parseInbound,
  type ControlInputMessage,
  type ControlResultMessage,
  type ViewAckMessage,
  type ViewFrameMessage,
  type WatchRequestMessage,
  type WatchResultMessage
} from './transport.js';
import { FrameRing, SubscriberCredit, type ScreenFrame } from './frames.js';
import type { ViewGateway } from './gateway.js';
import type { ControlChannel } from './control.js';

/** How the session reaches its client — a socket, a test array, … */
export interface LaneSink {
  send(message: ViewFrameMessage | WatchResultMessage | ControlResultMessage): void;
  close(code: number, reason: string): void;
}

export interface ViewLaneDeps {
  readonly gateway: ViewGateway;
  readonly control: ControlChannel;
  readonly hub: FrameHub;
  /** Live fence for admission checks — the store is the truth, not the ticket. */
  fenceOf(resourceId: string): Promise<number>;
  /**
   * Live use-authorization re-check for CONTINUED watching (2026-10-16
   * revocation gap): admission is point-in-time, but an established watch
   * keeps receiving frames until someone re-checks. Throttled per watch and
   * triggered from the frame path (push/ack); false drops the watch and
   * closes the lane with renegotiate semantics — the client's next ticket
   * negotiation is where the refusal becomes final (viewFacts guard).
   * Absent = this composition has no enterprise overlay.
   */
  verifyResourceUse?(resourceId: string): Promise<boolean>;
  /** Throttle window for the use re-check (default 2000ms — bounded staleness). */
  readonly useRecheckIntervalMs?: number;
  /** The authenticated account this session acts for (never from the wire). */
  readonly subjectId: string;
  readonly sink: LaneSink;
  now?(): number;
}

/** Per-resource watch state inside one session. */
interface WatchState {
  readonly resourceId: string;
  readonly subscriberId: string;
  readonly credit: SubscriberCredit;
  readonly frames: boolean;
  /** Last use-boundary re-check start; 0 = verify on the first frame. */
  lastVerifiedAt: number;
  verifyInFlight: boolean;
}

export interface FrameViewerChange {
  readonly resourceId: string;
  readonly viewers: number;
}

/**
 * Per-resource frame rings + push fan-out. The frame source (single writer
 * per resource, the capture runner) ingests here; sessions pre-register per
 * resource when a watch is admitted. A fence move drops every ring's live
 * subscribers: their tickets are dead by construction (the gateway killed
 * them), so the sessions are told to renegotiate rather than pixel-drift.
 */
export class FrameHub {
  private readonly rings = new Map<string, FrameRing>();
  private readonly listeners = new Map<string, Set<ViewLaneSession>>();
  private readonly viewerListeners = new Set<(event: FrameViewerChange) => void>();

  viewerCount(resourceId: string): number {
    return [...(this.listeners.get(resourceId) ?? [])].filter((session) =>
      session.wantsFrames(resourceId)
    ).length;
  }

  demandChanged(resourceId: string): void {
    this.emitViewerChange(resourceId, this.viewerCount(resourceId));
  }

  onViewerChange(listener: (event: FrameViewerChange) => void): () => void {
    this.viewerListeners.add(listener);
    return () => {
      this.viewerListeners.delete(listener);
    };
  }

  private emitViewerChange(resourceId: string, viewers: number): void {
    for (const listener of [...this.viewerListeners]) {
      try {
        listener({ resourceId, viewers });
      } catch {
        /* isolate viewer-listener errors from lane registration */
      }
    }
  }

  /** Ingest one frame from the source; notifies admitted viewers. */
  ingest(resourceId: string, frame: Omit<ScreenFrame, 'frameId'>, pixels?: Uint8Array): number {
    let ring = this.rings.get(resourceId);
    if (!ring) {
      ring = new FrameRing();
      this.rings.set(resourceId, ring);
    }
    const frameId = ring.ingest(frame, pixels);
    for (const session of this.listeners.get(resourceId) ?? []) session.push(resourceId);
    return frameId;
  }

  ring(resourceId: string): FrameRing | null {
    return this.rings.get(resourceId) ?? null;
  }

  /** A control transfer moved the fence: live viewers renegotiate. */
  fenceMoved(resourceId: string, discardFrames = false): void {
    // Same-owner control transfers can reuse the last static picture. Stops
    // and authorization revocation discard it; otherwise an idle browser
    // emits no new CDP frame and the returning viewer would remain blank.
    if (discardFrames) this.rings.get(resourceId)?.clear();
    for (const session of this.listeners.get(resourceId) ?? []) session.fenceMoved(resourceId);
  }

  register(session: ViewLaneSession, resourceId: string): void {
    let set = this.listeners.get(resourceId);
    if (!set) {
      set = new Set();
      this.listeners.set(resourceId, set);
    }
    const before = set.size;
    set.add(session);
    if (set.size !== before) this.emitViewerChange(resourceId, this.viewerCount(resourceId));
  }

  unregister(session: ViewLaneSession, resourceId: string): void {
    const set = this.listeners.get(resourceId);
    if (!set) return;
    const removed = set.delete(session);
    const remaining = set.size;
    if (remaining === 0) this.listeners.delete(resourceId);
    if (removed) this.emitViewerChange(resourceId, this.viewerCount(resourceId));
  }
}

const PROTOCOL_VIOLATION_CODE = 1002;
const FENCE_MOVED_CODE = 1008;
/** Wire `missed` cap mirrors the schema bound (transport.ts). */
const MISSED_CAP = 1_000;

export class ViewLaneSession {
  private readonly watches = new Map<string, WatchState>();
  private disposed = false;

  constructor(
    private readonly deps: ViewLaneDeps,
    private readonly now: () => number = deps.now ?? Date.now
  ) {}

  /** One parsed-or-dropped inbound wire message. */
  async handleInbound(raw: unknown): Promise<void> {
    if (this.disposed) return;
    const message = parseInbound(raw);
    if (!message) {
      // A versioned protocol: undecodable input is a protocol error, not noise
      // to ignore — the client and server disagree about the wire contract.
      this.deps.sink.close(PROTOCOL_VIOLATION_CODE, 'undecodable lane message');
      return;
    }
    if (message.lane === 'watch') return this.watch(message);
    if (message.lane === 'ack') return this.ack(message);
    return this.control(message);
  }

  /** Hub callback: a new frame exists for a watched resource. */
  push(resourceId: string): void {
    if (this.disposed) return;
    const state = this.watches.get(resourceId);
    if (!state) return;
    this.scheduleVerify(resourceId, state);
    if (!state.frames) return;
    const ring = this.deps.hub.ring(resourceId);
    const frame = ring?.latest() ?? null;
    if (!frame) return;
    // Bounded delivery: at zero credit the frame is DROPPED for this viewer
    // (keep-latest); the next ack skips to the newest, never replays.
    if (!state.credit.offer(frame.frameId)) return;
    this.sendFrame(resourceId, frame, 0);
  }

  /** Hub callback: the fence moved under this session's watch. */
  fenceMoved(resourceId: string): void {
    if (this.disposed) return;
    if (!this.watches.has(resourceId)) return;
    this.dropWatch(resourceId);
    // Watching authority died with the fence; the client renegotiates a
    // ticket (HTTP) and may reconnect. One honest disconnect, no zombie lane.
    this.deps.sink.close(FENCE_MOVED_CODE, 'fence moved; renegotiate the view ticket');
  }

  /** Socket closed / composition shutdown — stop holding hub interest. */
  dispose(): void {
    this.disposed = true;
    for (const resourceId of [...this.watches.keys()]) this.dropWatch(resourceId);
  }

  wantsFrames(resourceId: string): boolean {
    return this.watches.get(resourceId)?.frames ?? true;
  }

  watching(): readonly string[] {
    return [...this.watches.keys()];
  }

  private async watch(message: WatchRequestMessage): Promise<void> {
    const currentFence = await this.deps.fenceOf(message.resourceId);
    if (this.disposed) return;
    const admitted = this.deps.gateway.admit({
      ticketRef: message.ticketRef,
      subjectId: this.deps.subjectId,
      resourceId: message.resourceId,
      now: this.now(),
      currentFence
    });
    if ('refused' in admitted) {
      const result: WatchResultMessage = {
        wireVersion: VIEW_WIRE_VERSION,
        lane: 'watch_result',
        resourceId: message.resourceId,
        admitted: false,
        refused: admitted.refused
      };
      this.deps.sink.send(result);
      return;
    }
    // Re-watch on the same resource resets watch state and credit in place so
    // an unchanged viewer stays registered on FrameHub without a 1->0->1 flicker.
    const previous = this.watches.get(message.resourceId);
    const alreadyWatching = !!previous;
    if (previous) this.deps.gateway.releaseSubscriber(previous.subscriberId);
    const state: WatchState = {
      resourceId: message.resourceId,
      subscriberId: admitted.subscriber.subscriberId,
      credit: new SubscriberCredit(),
      frames: message.frames !== false,
      lastVerifiedAt: 0,
      verifyInFlight: false
    };
    this.watches.set(message.resourceId, state);
    if (!alreadyWatching) this.deps.hub.register(this, message.resourceId);
    else if (previous?.frames !== state.frames) this.deps.hub.demandChanged(message.resourceId);
    this.deps.sink.send({
      wireVersion: VIEW_WIRE_VERSION,
      lane: 'watch_result',
      resourceId: message.resourceId,
      admitted: true
    });
    // Resume: newest frame plus a missed marker, never a replay backlog.
    const snapshot = this.deps.hub.ring(message.resourceId)?.resume(message.cursor ?? null);
    if (snapshot && state.frames) {
      state.credit.offer(snapshot.frame.frameId);
      this.sendFrame(message.resourceId, snapshot.frame, Math.min(snapshot.missed, MISSED_CAP));
    }
  }

  private ack(message: ViewAckMessage): void {
    const state = this.watches.get(message.resourceId);
    if (!state) return;
    this.scheduleVerify(message.resourceId, state);
    // Whether the subscriber had frames DROPPED is a pre-ack fact — after
    // ack() the credit is full again and the lag is invisible.
    const wasLagging = state.credit.lagging();
    state.credit.ack(message.upToFrameId);
    if (!wasLagging || !state.frames) return;
    // Freed from lag: skip straight to the newest frame, marking the gap.
    const frame = this.deps.hub.ring(message.resourceId)?.latest();
    if (!frame) return;
    const skipped = Math.max(0, frame.frameId - state.credit.lastOfferedFrame() - 1);
    if (state.credit.offer(frame.frameId))
      this.sendFrame(message.resourceId, frame, Math.min(skipped, MISSED_CAP));
  }

  private async control(message: ControlInputMessage): Promise<void> {
    const settled = await this.deps.control.submit({
      token: message.controllerToken,
      action: message.action,
      expectedSubjectId: this.deps.subjectId,
      expectedResourceId: message.resourceId
    });
    // Receipt AND boundary refusal are both settled domain answers; the
    // wire carries which one, never a promise of later delivery.
    const result: ControlResultMessage =
      'receipt' in settled
        ? {
            wireVersion: VIEW_WIRE_VERSION,
            lane: 'control_result',
            resourceId: message.resourceId,
            requestKey: message.requestKey,
            settled: true,
            execution: settled.receipt.execution
          }
        : {
            wireVersion: VIEW_WIRE_VERSION,
            lane: 'control_result',
            resourceId: message.resourceId,
            requestKey: message.requestKey,
            settled: true,
            errorCode: settled.refused.code
          };
    this.deps.sink.send(result);
  }

  private sendFrame(resourceId: string, frame: ScreenFrame, missed: number): void {
    const message: ViewFrameMessage = {
      wireVersion: VIEW_WIRE_VERSION,
      lane: 'view',
      resourceId,
      frameId: frame.frameId,
      revision: frame.revision,
      frameRef: frame.frameRef,
      mimeType: frame.mimeType,
      byteSize: frame.byteSize,
      dataRef: frame.dataRef,
      transform: frame.transform,
      capturedAt: frame.capturedAt,
      ...(missed > 0 ? { missed } : {})
    };
    this.deps.sink.send(message);
  }

  /**
   * Throttled use-authorization re-check (revocation gate). Fired from the
   * frame path — push and ack — because those are the moments delivery
   * continues; the check itself is async and never blocks the frame: a frame
   * in flight while the verdict lands is the documented bounded staleness
   * (default 2s), not a violation. Refusal drops the watch and closes the
   * lane with the same renegotiate contract as a fence move — the client's
   * next negotiation is where the authority answer becomes final. A failed
   * check (store down) keeps the lane: availability of the watch must not
   * hinge on one transient read, and the next tick retries.
   */
  private scheduleVerify(resourceId: string, state: WatchState): void {
    const verify = this.deps.verifyResourceUse;
    if (!verify || state.verifyInFlight) return;
    if (this.now() - state.lastVerifiedAt < (this.deps.useRecheckIntervalMs ?? 2_000)) return;
    state.lastVerifiedAt = this.now();
    state.verifyInFlight = true;
    void verify(resourceId)
      .then((allowed) => {
        state.verifyInFlight = false;
        if (allowed || this.disposed) return;
        if (this.watches.get(resourceId) !== state) return;
        this.dropWatch(resourceId);
        this.deps.sink.close(
          FENCE_MOVED_CODE,
          'authorization revoked; renegotiate the view ticket'
        );
      })
      .catch(() => {
        state.verifyInFlight = false;
      });
  }

  private dropWatch(resourceId: string): void {
    const existing = this.watches.get(resourceId);
    if (!existing) return;
    this.watches.delete(resourceId);
    this.deps.gateway.releaseSubscriber(existing.subscriberId);
    this.deps.hub.unregister(this, resourceId);
  }
}
