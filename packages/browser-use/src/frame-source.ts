/**
 * Browser frame source (WP07 slice B, design §12.1) — the capture runner that
 * bridges the driver's CDP screencast into the view stack's FrameHub.
 *
 * Per resource: on session-started (browser.open / restart replacement) it
 * attaches a screencast; every capture is rate-gated (headless frames are
 * invalidation-driven, so the gate bounds artifact churn, not liveness),
 * stored as a bounded live frame or owner-attributed attachment, and ingested with the live
 * surface revision and a derived coordinate transform. Session-stopped
 * (close/restart) detaches and forgets per-resource state. A use-boundary
 * guard (enterprise revocation) is re-verified throttled on the frame path:
 * refusal stops the cast and hands the resource to the composition's
 * invalidation sweep — capture must not outlive its authority.
 *
 * Honesty notes (recorded in the WP07 ledger): the frame `revision` is the
 * registry's surface revision — it moves on navigation/topology/viewport
 * change, NOT on scroll; scroll-driven view revision is a later slice. Frame
 * attachments beyond the reap window (2× ring capacity) are removed
 * best-effort via the attachment port's optional remove — a plane without
 * removal keeps them (bounded by the rate gate), never silently.
 */

import { newEntityId } from '@keeco/ids';
import {
  imageDimensions,
  type InteractionStore,
  type OwnedAttachmentPort
} from '@keeco/interaction-runtime';
import {
  BROWSER_DRAG_INPUT_INTERVAL_MS,
  BROWSER_FRAME_MAX_EDGE_PX,
  BROWSER_FRAME_INTERVAL_MS
} from '@keeco/interaction-contracts';
import type { FrameHub, ScreenFrame } from '@keeco/interaction-view';
import type {
  ScreencastCapture,
  ScreencastHandle,
  SessionChange
} from '@keeco/browser-use-playwright';

/** The driver surface this source needs (PlaywrightProvider implements it). */
export interface ScreencastCapableProvider {
  onSessionChange(listener: (change: SessionChange) => void): () => void;
  startScreencast(
    resourceId: string,
    onCapture: (capture: ScreencastCapture) => void
  ): Promise<ScreencastHandle | null>;
  surfaceRevision(resourceId: string): number | null;
}

export interface BrowserFrameSourceDeps {
  readonly store: InteractionStore;
  readonly provider: ScreencastCapableProvider;
  readonly attachments: OwnedAttachmentPort;
  /** Minimum spacing between INGESTED frames (default shared live-view interval). */
  readonly minFrameIntervalMs?: number;
  /**
   * Bounded drop diagnostics (composition wires a rate-limited log): every
   * silent-drop path reports a precise reason. Dropping frames is by design
   * (liveness over completeness); being INVISIBLE about it is not — the
   * 2026-10-15 S3 investigation cost hours against a fully silent chain.
   */
  readonly onDropped?: (reason: string) => void;
  /**
   * Optional viewer demand source (`FrameHub`). When provided, CDP screencast
   * attaches only while at least one viewer is watching the resource, and
   * detaches after `idleStopDelayMs` once the last viewer leaves.
   */
  readonly viewerDemand?: Pick<FrameHub, 'viewerCount' | 'onViewerChange'>;
  /** Grace period before stopping an active cast after the last viewer disconnects. */
  readonly idleStopDelayMs?: number;
  /**
   * Enterprise use-boundary for CONTINUED production (2026-10-16 revocation
   * gap): admission-time checks guard browser.open, but an ESTABLISHED cast
   * keeps capturing until someone looks. Each resource's frames re-verify
   * throttled; refusal stops that resource's cast AND hands it to
   * onUnauthorized — the composition runs the same tombstone + lease-revoke +
   * fence sweep as endpoint DELETE, so established watchers are cut by the
   * fence move, not just future negotiations. Absent = no enterprise overlay
   * (unsealed resources are allowed by the guard anyway — personal browsers
   * never see a refusal).
   */
  readonly useGuard?: (input: {
    subjectId: string;
    resourceId: string;
  }) => Promise<{ allowed: true } | { refused: { code: string } }>;
  /** Throttle window for the use re-check (default 1000ms — bounded staleness). */
  readonly guardRecheckIntervalMs?: number;
  /** Refusal callback: composition-side invalidation sweep (may throw or reject → logged & retried). */
  readonly onUnauthorized?: (resourceId: string, code: string) => void | Promise<unknown>;
}

interface ResourceCast {
  handle: ScreencastHandle;
  attaching: boolean;
  refreshPending?: boolean;
  /** Frames are processed one-at-a-time per resource (keep-latest upstream). */
  chain: Promise<void>;
  pending?: ScreencastCapture;
  processing: boolean;
  lastIngestedAt: number;
  /** Last use-boundary re-check (revocation gate); 0 = check on first frame. */
  lastGuardCheckedAt: number;
  lastCaptureKey?: string;
  frameSessionId: string;
  sequence: number;
  /**
   * Attachment ids this resource's ring still serves, oldest first. Frames
   * falling out of the window are reaped (best-effort) — §15: capture bytes
   * must not accumulate without bound while a resource is live.
   */
  liveAttachmentIds: string[];
}

/**
 * Reap window: twice the FrameRing capacity (8) — a viewer resuming from a
 * slightly stale cursor still finds its frame; anything older is honestly
 * gone and the client resyncs (A27 keep-latest discipline).
 */
const REAP_WINDOW = 16;
// At most 4 MiB of transient motion pixels in an eight-frame resource ring.
const MAX_MOTION_FRAME_BYTES = 512 * 1024;
/** Cast attach retries against a tab still mid-navigation (see attach()). */
const ATTACH_RETRY_LIMIT = 4;
const ATTACH_RETRY_DELAY_MS = 500;

interface SessionCastMeta {
  frameSessionId: string;
  sequence: number;
  liveAttachmentIds: string[];
}

export class BrowserFrameSource {
  private readonly casts = new Map<string, ResourceCast>();
  private readonly liveSessions = new Set<string>();
  private readonly sessionMeta = new Map<string, SessionCastMeta>();
  private readonly idleStopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastViewerCounts = new Map<string, number>();
  private readonly unwatchedGuardCheckedAt = new Map<string, number>();
  private readonly guardInFlight = new Set<string>();
  private readonly revocationInFlight = new Set<string>();
  private readonly pendingRevocations = new Map<string, string>();
  private readonly transitions = new Map<string, Promise<void>>();
  private readonly teardowns = new Set<Promise<void>>();
  private stopAbort: AbortController | null = null;
  private guardTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeViewers: (() => void) | null = null;
  private readonly guardRecheckIntervalMs: number;
  private readonly idleStopDelayMs: number;

  constructor(
    private readonly deps: BrowserFrameSourceDeps,
    /** FrameHub.ingest — the single sink ingested frames reach. */
    private readonly sink:
      | (Pick<FrameHub, 'ingest'> & Partial<Pick<FrameHub, 'ring'>>)
      | ((resourceId: string, frame: Omit<ScreenFrame, 'frameId'>) => void)
  ) {
    this.guardRecheckIntervalMs = deps.guardRecheckIntervalMs ?? 1_000;
    this.idleStopDelayMs = Math.max(0, deps.idleStopDelayMs ?? 2_000);
  }

  private clearIdleStopTimer(resourceId: string): void {
    const timer = this.idleStopTimers.get(resourceId);
    if (!timer) return;
    clearTimeout(timer);
    this.idleStopTimers.delete(resourceId);
  }

  private runTransition(resourceId: string, fn: () => Promise<void>): Promise<void> {
    const previous = this.transitions.get(resourceId);
    const next = (previous ? previous.then(fn, fn) : fn()).finally(() => {
      if (this.transitions.get(resourceId) === next) {
        this.transitions.delete(resourceId);
      }
    });
    this.transitions.set(resourceId, next);
    return next;
  }

  private startCast(resourceId: string): void {
    // attach() handles its own failures (retry, honest drop) — but never
    // let ANY rejection escape the lifecycle listener: an unhandled
    // rejection here crashes the host process (2026-10-16 revocation
    // acceptance run 6: Page.startScreencast raced a page navigation).
    void this.runTransition(resourceId, () => this.attach(resourceId)).catch((error: unknown) => {
      this.deps.onDropped?.(
        'attach-error:' + resourceId + ':' + String(error instanceof Error ? error.message : error)
      );
    });
  }

  private trackTeardown(promise: Promise<void>): Promise<void> {
    const tracked = promise
      .catch(() => undefined)
      .finally(() => {
        this.teardowns.delete(tracked);
      });
    this.teardowns.add(tracked);
    return tracked;
  }

  private rotateNamespaceOnDrainTimeout(resourceId: string, entry: ResourceCast): void {
    const meta = this.sessionMeta.get(resourceId);
    if (meta && meta.frameSessionId === entry.frameSessionId) {
      meta.frameSessionId = newEntityId();
      meta.liveAttachmentIds = [];
    }
  }

  private needsIdleGuard(resourceId: string): boolean {
    const cast = this.casts.get(resourceId);
    return !cast || (cast.attaching && this.deps.viewerDemand?.viewerCount(resourceId) === 0);
  }

  private updateGuardTimer(): void {
    if (this.stopped || (!this.deps.useGuard && this.pendingRevocations.size === 0)) {
      if (this.guardTimer) {
        clearTimeout(this.guardTimer);
        this.guardTimer = undefined;
      }
      return;
    }
    const now = Date.now();
    let minDelayMs: number | undefined;
    for (const id of this.pendingRevocations.keys()) {
      if (!this.revocationInFlight.has(id)) {
        const wait = Math.max(10, this.guardRecheckIntervalMs);
        minDelayMs = minDelayMs === undefined ? wait : Math.min(minDelayMs, wait);
      }
    }
    if (this.deps.useGuard) {
      for (const id of this.liveSessions) {
        if (
          !this.needsIdleGuard(id) ||
          this.guardInFlight.has(id) ||
          this.pendingRevocations.has(id)
        ) {
          continue;
        }
        const last = this.unwatchedGuardCheckedAt.get(id) ?? 0;
        const nextDue = last > 0 ? last + this.guardRecheckIntervalMs : 0;
        const wait =
          nextDue > now
            ? Math.max(10, nextDue - now + 1)
            : Math.max(10, this.guardRecheckIntervalMs);
        minDelayMs = minDelayMs === undefined ? wait : Math.min(minDelayMs, wait);
      }
    }
    if (minDelayMs === undefined) {
      if (this.guardTimer) {
        clearTimeout(this.guardTimer);
        this.guardTimer = undefined;
      }
      return;
    }
    if (this.guardTimer) return;
    this.guardTimer = setTimeout(() => {
      this.guardTimer = undefined;
      this.recheckUnwatchedGuards();
      this.updateGuardTimer();
    }, minDelayMs);
    this.guardTimer.unref?.();
  }

  private async runRevocationSweep(resourceId: string, code: string): Promise<void> {
    if (this.revocationInFlight.has(resourceId)) return;
    this.revocationInFlight.add(resourceId);
    try {
      await Promise.resolve().then(() => this.deps.onUnauthorized?.(resourceId, code));
      if (this.pendingRevocations.get(resourceId) === code) {
        this.pendingRevocations.delete(resourceId);
      }
    } catch (error) {
      this.deps.onDropped?.(
        'unauthorized-sweep-error:' +
          resourceId +
          ':' +
          String(error instanceof Error ? error.message : error)
      );
    } finally {
      this.revocationInFlight.delete(resourceId);
      this.updateGuardTimer();
    }
  }

  private async recheckUnwatchedResource(resourceId: string): Promise<void> {
    if (
      this.stopped ||
      !this.deps.useGuard ||
      !this.needsIdleGuard(resourceId) ||
      !this.liveSessions.has(resourceId) ||
      this.guardInFlight.has(resourceId)
    ) {
      return;
    }
    const last = this.unwatchedGuardCheckedAt.get(resourceId) ?? 0;
    if (Date.now() - last < this.guardRecheckIntervalMs) return;
    this.guardInFlight.add(resourceId);
    let refusedCode: string | undefined;
    try {
      this.unwatchedGuardCheckedAt.set(resourceId, Date.now());
      const resource = await this.deps.store.getResource(resourceId).catch(() => null);
      if (!resource || this.stopped || !this.liveSessions.has(resourceId)) return;
      const verdict = await this.deps.useGuard({
        subjectId: resource.ownerSubjectId,
        resourceId
      });
      if ('refused' in verdict && !this.stopped && this.liveSessions.has(resourceId)) {
        this.deps.onDropped?.('use-unauthorized:' + resourceId + ':' + verdict.refused.code);
        refusedCode = verdict.refused.code;
      }
    } catch (error) {
      this.deps.onDropped?.(
        'use-guard-error:' +
          resourceId +
          ':' +
          String(error instanceof Error ? error.message : error)
      );
    } finally {
      this.guardInFlight.delete(resourceId);
      this.updateGuardTimer();
    }
    if (refusedCode) {
      this.revokeSession(resourceId, refusedCode);
    }
  }

  private recheckUnwatchedGuards(): void {
    if (this.stopped) return;
    for (const [resourceId, code] of [...this.pendingRevocations]) {
      void this.runRevocationSweep(resourceId, code);
    }
    if (this.deps.useGuard) {
      for (const resourceId of [...this.liveSessions]) {
        if (!this.pendingRevocations.has(resourceId)) {
          void this.recheckUnwatchedResource(resourceId);
        }
      }
    }
  }

  private revokeSession(resourceId: string, code: string): void {
    if (this.stopped) return;
    const evicted = this.casts.get(resourceId);
    if (evicted) this.casts.delete(resourceId);
    this.liveSessions.delete(resourceId);
    this.clearIdleStopTimer(resourceId);
    this.sessionMeta.delete(resourceId);
    this.unwatchedGuardCheckedAt.delete(resourceId);
    this.pendingRevocations.set(resourceId, code);
    if (evicted) {
      this.trackTeardown(
        (async () => {
          if (!evicted.attaching) {
            await evicted.handle.stop().catch(() => undefined);
          }
          await this.drainCastChain(resourceId, evicted);
        })()
      );
    }
    void this.runRevocationSweep(resourceId, code);
    this.updateGuardTimer();
  }

  private detachIfIdle(resourceId: string): void {
    void this.runTransition(resourceId, async () => {
      if (
        !this.stopped &&
        this.liveSessions.has(resourceId) &&
        (this.deps.viewerDemand?.viewerCount(resourceId) ?? 0) > 0
      ) {
        return;
      }
      await this.detachNow(resourceId);
    }).catch(() => undefined);
  }

  private scheduleIdleStop(resourceId: string): void {
    if (!this.casts.has(resourceId) || this.idleStopTimers.has(resourceId)) return;
    if (this.idleStopDelayMs === 0) {
      this.detachIfIdle(resourceId);
      return;
    }
    const timer = setTimeout(() => {
      this.idleStopTimers.delete(resourceId);
      if ((this.deps.viewerDemand?.viewerCount(resourceId) ?? 0) === 0) {
        this.detachIfIdle(resourceId);
      }
    }, this.idleStopDelayMs);
    timer.unref?.();
    this.idleStopTimers.set(resourceId, timer);
  }

  /**
   * Subscribe to the session lifecycle. Call BEFORE the first browser.open:
   * the driver exposes no live-session enumeration, and in production the
   * source starts at composition time, ahead of any session.
   */
  start(): void {
    if (this.unsubscribe) return;
    this.stopped = false;
    this.stopAbort = new AbortController();
    this.unsubscribe = this.deps.provider.onSessionChange((change) => {
      if (change.kind === 'started') {
        this.pendingRevocations.delete(change.resourceId);
        this.liveSessions.add(change.resourceId);
        this.clearIdleStopTimer(change.resourceId);
        if (!this.deps.viewerDemand || this.deps.viewerDemand.viewerCount(change.resourceId) > 0) {
          this.startCast(change.resourceId);
        } else {
          this.updateGuardTimer();
        }
      } else {
        this.liveSessions.delete(change.resourceId);
        this.clearIdleStopTimer(change.resourceId);
        this.sessionMeta.delete(change.resourceId);
        this.lastViewerCounts.delete(change.resourceId);
        this.unwatchedGuardCheckedAt.delete(change.resourceId);
        void this.detach(change.resourceId).catch(() => undefined);
        this.updateGuardTimer();
      }
    });
    if (this.deps.viewerDemand) {
      this.unsubscribeViewers = this.deps.viewerDemand.onViewerChange(({ resourceId, viewers }) => {
        const previous = this.lastViewerCounts.get(resourceId) ?? 0;
        if (viewers > 0) this.lastViewerCounts.set(resourceId, viewers);
        else this.lastViewerCounts.delete(resourceId);
        if (viewers > 0) {
          this.clearIdleStopTimer(resourceId);
          if (!this.liveSessions.has(resourceId) || this.pendingRevocations.has(resourceId)) return;
          const existing = this.casts.get(resourceId);
          if (existing) {
            if (viewers > previous) {
              if (existing.attaching) {
                existing.refreshPending = true;
              } else if (
                typeof this.sink !== 'function' &&
                !this.sink.ring?.(resourceId)?.latest()
              ) {
                delete existing.lastCaptureKey;
                void existing.handle.refresh?.().catch(() => undefined);
              } else {
                void existing.handle.refresh?.(true).catch(() => undefined);
              }
            }
          } else {
            this.startCast(resourceId);
          }
        } else {
          this.scheduleIdleStop(resourceId);
          this.updateGuardTimer();
        }
      });
    }
  }

  /** Stop every cast (process shutdown); the provider disposes its sessions. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopAbort?.abort();
    this.stopAbort = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeViewers?.();
    this.unsubscribeViewers = null;
    if (this.guardTimer) {
      clearTimeout(this.guardTimer);
      this.guardTimer = undefined;
    }
    for (const timer of this.idleStopTimers.values()) clearTimeout(timer);
    this.idleStopTimers.clear();
    const activeCasts = [...this.casts.entries()];
    this.casts.clear();
    this.liveSessions.clear();
    this.sessionMeta.clear();
    this.lastViewerCounts.clear();
    this.unwatchedGuardCheckedAt.clear();
    this.pendingRevocations.clear();
    await Promise.allSettled([
      ...this.teardowns,
      ...activeCasts.map(async ([resourceId, entry]) => {
        if (!entry.attaching) {
          await entry.handle.stop().catch(() => undefined);
        }
        await this.drainCastChain(resourceId, entry);
      })
    ]);
  }

  private async drainCastChain(resourceId: string, entry: ResourceCast): Promise<boolean> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    await Promise.race([
      entry.chain.catch(() => undefined),
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          resolve();
        }, 5_000);
        timeoutId.unref?.();
      })
    ]).finally(() => {
      if (timeoutId) clearTimeout(timeoutId);
    });
    if (timedOut) {
      this.rotateNamespaceOnDrainTimeout(resourceId, entry);
      this.deps.onDropped?.('drain-timeout:' + resourceId);
    }
    return timedOut;
  }

  private async attach(resourceId: string): Promise<void> {
    if (
      this.stopped ||
      this.casts.has(resourceId) ||
      !this.liveSessions.has(resourceId) ||
      this.pendingRevocations.has(resourceId) ||
      (this.deps.viewerDemand && this.deps.viewerDemand.viewerCount(resourceId) === 0)
    ) {
      this.updateGuardTimer();
      return;
    }
    let meta = this.sessionMeta.get(resourceId);
    if (!meta) {
      meta = { frameSessionId: newEntityId(), sequence: 0, liveAttachmentIds: [] };
      this.sessionMeta.set(resourceId, meta);
    }
    const entry: ResourceCast = {
      handle: { stop: async () => undefined },
      attaching: true,
      chain: Promise.resolve(),
      processing: false,
      lastIngestedAt: 0,
      lastGuardCheckedAt: 0,
      frameSessionId: meta.frameSessionId,
      sequence: meta.sequence,
      liveAttachmentIds: meta.liveAttachmentIds
    };
    // Reserve the slot BEFORE the async attach so a rapid started→stopped
    // sequence cannot leak a second cast for the same resource.
    this.casts.set(resourceId, entry);
    this.updateGuardTimer();
    // The attach races the tool's own navigation: the session 'started' event
    // fires while the tab is still settling on its target URL, and a CDP
    // session created mid-navigation refuses Page.startScreencast. Retry
    // bounded; a permanent failure drops the reserved slot honestly (the
    // resource lives, view negotiation reports no live transport) instead of
    // wedging the slot with a dead cast.
    let handle: ScreencastHandle | null = null;
    let failure = '';
    for (let attempt = 0; attempt < ATTACH_RETRY_LIMIT; attempt += 1) {
      if (
        this.stopped ||
        this.casts.get(resourceId) !== entry ||
        !this.liveSessions.has(resourceId) ||
        this.pendingRevocations.has(resourceId) ||
        (this.deps.viewerDemand && this.deps.viewerDemand.viewerCount(resourceId) === 0)
      ) {
        if (this.casts.get(resourceId) === entry) this.casts.delete(resourceId);
        this.updateGuardTimer();
        await this.drainCastChain(resourceId, entry);
        return;
      }
      try {
        handle = await this.deps.provider.startScreencast(resourceId, (capture) => {
          this.onCapture(resourceId, entry, capture);
        });
        break;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        if (attempt < ATTACH_RETRY_LIMIT - 1) {
          this.deps.onDropped?.('attach-retry:' + resourceId + ':' + failure);
          const signal = this.stopAbort?.signal;
          if (!signal?.aborted) {
            await new Promise<void>((done) => {
              const onAbort = () => {
                clearTimeout(timer);
                done();
              };
              const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                done();
              }, ATTACH_RETRY_DELAY_MS);
              timer.unref?.();
              signal?.addEventListener('abort', onAbort, { once: true });
            });
          }
        }
      }
    }
    if (!handle && failure) {
      if (this.casts.get(resourceId) === entry) this.casts.delete(resourceId);
      this.updateGuardTimer();
      await this.drainCastChain(resourceId, entry);
      this.deps.onDropped?.('attach-failed:' + resourceId + ':' + failure);
      return;
    }
    if (!handle) {
      // The session ended between the event and the attach — forget the slot.
      if (this.casts.get(resourceId) === entry) this.casts.delete(resourceId);
      this.updateGuardTimer();
      await this.drainCastChain(resourceId, entry);
      this.deps.onDropped?.('attach-no-live-session:' + resourceId);
      return;
    }
    if (
      this.stopped ||
      this.casts.get(resourceId) !== entry ||
      this.sessionMeta.get(resourceId) !== meta ||
      !this.liveSessions.has(resourceId) ||
      this.pendingRevocations.has(resourceId) ||
      (this.deps.viewerDemand &&
        this.deps.viewerDemand.viewerCount(resourceId) === 0 &&
        this.idleStopDelayMs === 0)
    ) {
      // A stop (or immediate zero-grace viewer disconnect) raced the attach.
      if (this.casts.get(resourceId) === entry) this.casts.delete(resourceId);
      this.updateGuardTimer();
      await handle.stop().catch(() => undefined);
      await this.drainCastChain(resourceId, entry);
      return;
    }
    // Re-sync namespace/ids in case drainCastChain timed out and rotated sessionMeta.
    entry.frameSessionId = meta.frameSessionId;
    entry.sequence = meta.sequence;
    entry.liveAttachmentIds = meta.liveAttachmentIds;
    entry.handle = handle;
    entry.attaching = false;
    if (this.deps.viewerDemand && this.deps.viewerDemand.viewerCount(resourceId) === 0) {
      this.scheduleIdleStop(resourceId);
    } else if (entry.refreshPending) {
      entry.refreshPending = false;
      if (typeof this.sink !== 'function' && !this.sink.ring?.(resourceId)?.latest()) {
        delete entry.lastCaptureKey;
        void handle.refresh?.().catch(() => undefined);
      } else {
        void handle.refresh?.(true).catch(() => undefined);
      }
    }
  }

  private detach(resourceId: string): Promise<void> {
    return this.runTransition(resourceId, () => this.detachNow(resourceId));
  }

  private async detachNow(resourceId: string): Promise<void> {
    this.clearIdleStopTimer(resourceId);
    const entry = this.casts.get(resourceId);
    if (!entry) return;
    this.casts.delete(resourceId);
    this.updateGuardTimer();
    // Wait for active cleanup at shutdown, without joining transitions queued behind an attach.
    await this.trackTeardown(
      (async () => {
        await entry.handle.stop().catch(() => undefined);
        await this.drainCastChain(resourceId, entry);
      })()
    );
  }

  private onCapture(resourceId: string, entry: ResourceCast, capture: ScreencastCapture): void {
    // Keep the newest pending frame, including the final paint of a resize.
    // Dropping every frame inside the rate window can leave a static page stale.
    entry.pending = capture;
    if (entry.processing) return;
    entry.processing = true;
    entry.chain = (async () => {
      try {
        while (entry.pending && this.casts.get(resourceId) === entry) {
          const interval =
            this.deps.minFrameIntervalMs ??
            (entry.pending.motion ? BROWSER_DRAG_INPUT_INTERVAL_MS : BROWSER_FRAME_INTERVAL_MS);
          const wait = interval - (Date.now() - entry.lastIngestedAt);
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          const latest = entry.pending;
          delete entry.pending;
          if (latest) await this.processCapture(resourceId, entry, latest);
        }
      } finally {
        entry.processing = false;
        delete entry.pending;
      }
    })();
  }

  private async processCapture(
    resourceId: string,
    entry: ResourceCast,
    capture: ScreencastCapture
  ): Promise<void> {
    try {
      if (this.casts.get(resourceId) !== entry) return;
      const revision = capture.surfaceRevision ?? this.deps.provider.surfaceRevision(resourceId);
      if (revision !== this.deps.provider.surfaceRevision(resourceId)) return;
      const resource = await this.deps.store.getResource(resourceId);
      if (!resource) {
        this.deps.onDropped?.('resource-unknown:' + resourceId);
        return;
      }
      // Use-boundary re-check (revocation gate): throttled, on the frame path
      // itself — an established cast must stop producing when the enterprise
      // authority behind it dies, regardless of when any client reconnects.
      // Frames are owner-attributed, so the principal is the resource owner.
      if (
        this.deps.useGuard &&
        Date.now() - entry.lastGuardCheckedAt >= this.guardRecheckIntervalMs
      ) {
        entry.lastGuardCheckedAt = Date.now();
        let verdict: { allowed: true } | { refused: { code: string } };
        try {
          verdict = await this.deps.useGuard({
            subjectId: resource.ownerSubjectId,
            resourceId
          });
        } catch (error) {
          // A guard outage is NOT permission: the frame drops (fail-closed on
          // production) with its own reason; the cast lives and the next
          // window retries — availability, not a silent bypass.
          this.deps.onDropped?.(
            'use-guard-error:' +
              resourceId +
              ':' +
              String(error instanceof Error ? error.message : error)
          );
          return;
        }
        if ('refused' in verdict) {
          if (
            this.stopped ||
            !this.liveSessions.has(resourceId) ||
            this.casts.get(resourceId) !== entry
          ) {
            return;
          }
          // Stop THIS cast, then invalidate the resource through the callback
          // (tombstone + lease revoke + fence move): established watchers are
          // cut by the fence, and future negotiations refuse at viewFacts —
          // revocation is not allowed to live on as "owner history".
          this.deps.onDropped?.('use-unauthorized:' + resourceId + ':' + verdict.refused.code);
          this.revokeSession(resourceId, verdict.refused.code);
          return;
        }
      }
      const dimensions = imageDimensions(capture.mimeType, capture.bytes);
      if (!dimensions || capture.deviceWidth <= 0 || capture.deviceHeight <= 0) {
        this.deps.onDropped?.(
          'frame-unreadable:' +
            resourceId +
            (dimensions ? '' : `:${capture.mimeType}`) +
            (capture.deviceWidth > 0 && capture.deviceHeight > 0 ? '' : ':no-device-metadata')
        );
        return;
      }
      if (
        dimensions.width > BROWSER_FRAME_MAX_EDGE_PX ||
        dimensions.height > BROWSER_FRAME_MAX_EDGE_PX
      ) {
        this.deps.onDropped?.(
          `frame-oversized:${resourceId}:${dimensions.width}x${dimensions.height}`
        );
        return;
      }
      // Repeated static paints need neither another attachment write nor a
      // React image update. Authority is still rechecked above; a transfer or
      // geometry change must publish a fresh frame even when pixels match.
      const captureKey = `${capture.digest}:${revision}:${resource.fence}:${capture.deviceWidth}:${capture.deviceHeight}`;
      if (captureKey === entry.lastCaptureKey) return;
      const motionPixels =
        typeof this.sink !== 'function' &&
        capture.motion &&
        capture.byteSize <= MAX_MOTION_FRAME_BYTES;
      const dataRef = motionPixels
        ? newEntityId()
        : await this.writeAttachment(resourceId, entry, capture, resource.ownerSubjectId, revision);
      if (
        !dataRef ||
        this.casts.get(resourceId) !== entry ||
        revision !== this.deps.provider.surfaceRevision(resourceId)
      )
        return;
      entry.sequence += 1;
      entry.lastIngestedAt = Date.now();
      entry.lastCaptureKey = captureKey;
      const meta = this.sessionMeta.get(resourceId);
      if (meta) {
        meta.sequence = entry.sequence;
        meta.liveAttachmentIds = entry.liveAttachmentIds;
      }
      const surfaceRevision = revision;
      const frame: Omit<ScreenFrame, 'frameId'> = {
        revision: surfaceRevision ?? 1,
        frameRef: `cdp:${resourceId}:${entry.sequence}`,
        mimeType: capture.mimeType,
        byteSize: capture.byteSize,
        dataRef,
        transform: {
          transformRevision: capture.transformRevision ?? surfaceRevision ?? 1,
          origin: { x: 0, y: 0 },
          scale: dimensions.width / capture.deviceWidth,
          rotation: '0',
          capturedWidthPx: dimensions.width,
          capturedHeightPx: dimensions.height,
          logicalWidth: capture.deviceWidth,
          logicalHeight: capture.deviceHeight
        },
        capturedAt: capture.capturedAt
      };
      if (typeof this.sink === 'function') this.sink(resourceId, frame);
      else this.sink.ingest(resourceId, frame, motionPixels ? capture.bytes : undefined);
    } catch (error) {
      // A failed frame pipeline step drops that frame; casting continues —
      // but never invisibly: the composition's rate-limited log hears it.
      this.deps.onDropped?.(
        'frame-write-failed:' +
          resourceId +
          ':' +
          String(error instanceof Error ? error.message : error)
      );
    }
  }

  private async writeAttachment(
    resourceId: string,
    entry: ResourceCast,
    capture: ScreencastCapture,
    ownerSubjectId: string,
    revision: number | null
  ): Promise<string | undefined> {
    const written = await this.deps.attachments.write({
      ownerSubjectId,
      runId: entry.frameSessionId,
      mimeType: capture.mimeType,
      byteSize: capture.byteSize,
      digest: capture.digest,
      bytes: capture.bytes
    });
    if (
      this.casts.get(resourceId) !== entry ||
      revision !== this.deps.provider.surfaceRevision(resourceId)
    ) {
      // Content addressing may reuse an attachment still served by the ring.
      if (!entry.liveAttachmentIds.includes(written.attachmentId))
        await this.deps.attachments
          .remove?.({
            attachmentId: written.attachmentId,
            ownerSubjectId
          })
          .catch(() => undefined);
      return;
    }
    // Reap window maintenance: a repeated digest keeps one id (content
    // addressing dedupes); ids leaving the window are removed best-effort.
    // Reaping never blocks the frame — a failed remove drops to the next
    // frame's sweep, and absence of a remove port means "keep everything".
    const window = entry.liveAttachmentIds.filter((id) => id !== written.attachmentId);
    window.push(written.attachmentId);
    const reaped = window.splice(0, Math.max(0, window.length - REAP_WINDOW));
    entry.liveAttachmentIds = window;
    const meta = this.sessionMeta.get(resourceId);
    if (meta) meta.liveAttachmentIds = window;
    if (reaped.length > 0 && this.deps.attachments.remove) {
      for (const attachmentId of reaped) {
        await this.deps.attachments.remove({ attachmentId, ownerSubjectId }).catch(() => undefined);
      }
    }
    return written.attachmentId;
  }
}
