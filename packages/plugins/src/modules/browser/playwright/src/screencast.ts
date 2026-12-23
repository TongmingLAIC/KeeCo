/**
 * CDP screencast frame source (WP07 slice B, design §12.1) — the driver-level
 * capture path for `cdp-screencast` view transport.
 *
 * One CDP session per resource page. Frames are INVALIDATION-DRIVEN in
 * headless (WP01 spike: the frame rhythm follows content change, not vsync —
 * `view.live_frames` must never promise a fixed fps), so this module only
 * forwards settled screenshots or native motion frames plus the layout metadata
 * needed to derive the coordinate transform. The CAPTURE runner acknowledges
 * every frame to Chromium even when the consumer drops it — a missing ack
 * stalls the stream permanently.
 *
 * Attachment writing, rate gating and FrameHub ingestion live one level up
 * (@keeco/browser-use frame-source): this module stays driver-only, with no
 * knowledge of the interaction store or the artifact plane.
 */

import {
  BROWSER_DRAG_FRAME_INTERVAL_MS,
  BROWSER_DRAG_INPUT_INTERVAL_MS,
  BROWSER_FRAME_MAX_EDGE_PX,
  BROWSER_FRAME_INTERVAL_MS
} from '@keeco/interaction-contracts';
import { createHash } from 'node:crypto';
import type { BrowserContext, CDPSession, Frame, Page } from 'playwright';

import type { ScreencastCapture, ScreencastHandle } from '@keeco/interaction-contracts';
export type {
  ScreencastCapture,
  ScreencastHandle,
  CaptureInput
} from '@keeco/interaction-contracts';

export interface ScreencastOptions {
  /** Shared with viewport emulation: Chromium screenshot scale is session-local. */
  readonly cdpSession?: CDPSession;
  readonly surfaceRevision?: () => number;
  readonly deviceScaleFactor?: () => number;
  /** Local Chromium swap timestamps share the host clock. Ignore a queued
   * pre-gesture paint which would otherwise consume the first motion interval. */
  readonly earliestMotionPaint?: () => number | undefined;
  /** Lossless by default: text edges must survive live viewing. */
  readonly format?: 'png' | 'jpeg';
  /** JPEG quality 1–100 when explicitly selecting JPEG. */
  readonly quality?: number;
  /** Capture ceiling in px; the live-view budget is separate from model images. */
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  /** True while driver input is active (including inputs started before attach). */
  readonly inputActive?: () => boolean;
  /** Track the raw CDP screenshot barrier across screencast stop/rebind. */
  readonly onScreenshotPending?: (promise: Promise<void>) => void;
}

interface ScreencastFrameParams {
  readonly data?: string;
  readonly refresh?: boolean;
  readonly sessionId?: number;
  readonly metadata?: {
    readonly timestamp?: number;
    readonly deviceWidth?: number;
    readonly deviceHeight?: number;
  };
}

/**
 * Start a screencast on one page. `onCapture` runs per frame; it may be
 * async, but a slow consumer does NOT stall Chromium (the ack happens
 * immediately, captures are keep-latest upstream of the callback).
 */
export async function startScreencast(
  page: Page,
  options: ScreencastOptions,
  onCapture: (capture: ScreencastCapture) => void
): Promise<ScreencastHandle> {
  const context = page.context() as BrowserContext;
  const cdp: CDPSession = options.cdpSession ?? (await context.newCDPSession(page));
  let stopped = false;
  const format = options.format ?? 'png';
  let inputs = 0;
  let motion = false;
  let scrolling = false;
  let lastScrollPaint = 0;
  let motionStartedAt = 0;
  let generation = 0;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let deliverTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: (ScreencastFrameParams & { revision: number | undefined }) | undefined;
  let snapshot: Promise<void> | undefined;
  let abandonSnapshot: (() => void) | undefined;
  let documentSequence = 0;
  let snapshotDocument = 0;
  let publishedRevision: number | undefined;
  let lastIdlePaint: string | undefined;
  // Provision starts the cast before navigating from about:blank. Let that
  // first document commit before requesting a lossless compositor snapshot.
  let lastPublishedAt = Date.now();
  let stillFailures = 0;

  function publish(
    data: string,
    moving: boolean,
    revision: number | undefined,
    params: ScreencastFrameParams
  ) {
    const viewport = page.viewportSize();
    const bytes = Buffer.from(data, 'base64');
    lastPublishedAt = Date.now();
    publishedRevision = revision;
    onCapture({
      bytes,
      mimeType: moving || format === 'jpeg' ? 'image/jpeg' : 'image/png',
      byteSize: bytes.length,
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      capturedAt: new Date().toISOString(),
      ...(moving ? { motion: true } : {}),
      deviceWidth: viewport?.width ?? params.metadata?.deviceWidth ?? 0,
      deviceHeight: viewport?.height ?? params.metadata?.deviceHeight ?? 0,
      ...(revision === undefined ? {} : { surfaceRevision: revision })
    });
  }

  function deliver() {
    if (!pending || stopped || snapshot || deliverTimer) return;
    const interval = !motion
      ? BROWSER_FRAME_INTERVAL_MS
      : scrolling || Date.now() - motionStartedAt < BROWSER_FRAME_INTERVAL_MS
        ? BROWSER_DRAG_INPUT_INTERVAL_MS
        : BROWSER_DRAG_FRAME_INTERVAL_MS;
    const wait = interval - (Date.now() - lastPublishedAt);
    if (wait > 0) {
      deliverTimer = setTimeout(() => {
        deliverTimer = undefined;
        deliver();
      }, wait);
      return;
    }
    const params = pending;
    pending = undefined;
    const revision = options.surfaceRevision?.();
    if (motion || options.inputActive?.()) {
      if (params.data && revision === params.revision) publish(params.data, true, revision, params);
      return;
    }
    // A screenshot can invalidate the compositor. An unchanged paint echoed
    // back by Chromium must not trigger an endless series of still captures.
    const idlePaint =
      params.data &&
      [
        revision,
        options.deviceScaleFactor?.(),
        createHash('sha256').update(params.data).digest('hex')
      ].join(':');
    if (!params.refresh && idlePaint && lastIdlePaint === idlePaint) return;
    const version = generation;
    const documentAtCapture = documentSequence;
    snapshotDocument = documentAtCapture;
    const documentGone = new Promise<void>((resolve) => {
      abandonSnapshot = resolve;
    });
    const capture = cdp
      .send('Page.captureScreenshot', {
        format,
        captureBeyondViewport: false,
        optimizeForSpeed: true,
        ...(format === 'jpeg' ? { quality: options.quality ?? 90 } : {})
      })
      .then(({ data }) => {
        if (
          !stopped &&
          generation === version &&
          documentSequence === documentAtCapture &&
          revision === options.surfaceRevision?.()
        ) {
          stillFailures = 0;
          lastIdlePaint = idlePaint;
          publish(data, false, revision, params);
        }
      })
      .catch(() => {
        // Starting during a navigation can lose both the still and the only
        // invalidation of a static page. Retry briefly even if nothing repaints.
        if (!stopped && generation === version && !motion && ++stillFailures <= 3) {
          pending ??= { refresh: true, revision: options.surfaceRevision?.() };
          lastPublishedAt = Date.now();
        }
      });
    options.onScreenshotPending?.(capture);
    snapshot = Promise.race([capture, documentGone]).finally(() => {
      snapshot = undefined;
      abandonSnapshot = undefined;
      deliver();
    });
  }

  function resetPending() {
    generation++;
    clearTimeout(deliverTimer);
    deliverTimer = undefined;
    pending = undefined;
    lastPublishedAt = 0;
  }

  function settle() {
    if (inputs || stopped) return;
    motion = false;
    scrolling = false;
    resetPending();
    pending = { refresh: true, revision: options.surfaceRevision?.() };
    deliver();
  }

  const onFrame = (params: ScreencastFrameParams) => {
    void cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId ?? 0 }).catch(() => {});
    if (stopped || !params.data) return;
    if (scrolling) lastScrollPaint = Date.now();
    const earliest = motion ? options.earliestMotionPaint?.() : undefined;
    if (
      earliest !== undefined &&
      (params.metadata?.timestamp ?? Date.now() / 1000) * 1000 < earliest
    )
      return;
    pending = {
      ...params,
      refresh: pending?.refresh === true,
      revision: options.surfaceRevision?.()
    };
    deliver();
  };
  // Chromium can leave a screenshot from a replaced document unanswered.
  // Ignore DOMContentLoaded for the document being captured: its HiDPI
  // screenshot still has to finish restoring viewport metrics before input.
  const onNavigate = (frame: Frame) => {
    if (frame === page.mainFrame()) documentSequence++;
  };
  const onDocument = () => {
    stillFailures = 0;
    if (!abandonSnapshot || snapshotDocument === documentSequence || stopped) return;
    generation++;
    abandonSnapshot();
    if (!motion) pending = { refresh: true, revision: options.surfaceRevision?.() };
  };
  page.on('framenavigated', onNavigate);
  page.on('domcontentloaded', onDocument);
  cdp.on('Page.screencastFrame', onFrame);
  try {
    // Keep a single native compositor stream ready for the first input. Its
    // invalidations also drive the full-resolution stills used while reading.
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 68,
      maxWidth: Math.min(1600, options.maxWidth ?? BROWSER_FRAME_MAX_EDGE_PX),
      maxHeight: Math.min(1600, options.maxHeight ?? BROWSER_FRAME_MAX_EDGE_PX)
    });
  } catch (error) {
    stopped = true;
    page.off('framenavigated', onNavigate);
    page.off('domcontentloaded', onDocument);
    cdp.off('Page.screencastFrame', onFrame);
    if (!options.cdpSession) await cdp.detach().catch(() => {});
    throw error;
  }

  if (publishedRevision === undefined && !snapshot && !options.inputActive?.()) {
    pending = { refresh: true, revision: options.surfaceRevision?.() };
    deliver();
  }

  return {
    beginInput(kind) {
      clearTimeout(settleTimer);
      scrolling = kind === 'scroll';
      if (!motion) {
        resetPending();
        motion = true;
        motionStartedAt = Date.now();
      }
      inputs++;
      // Still capture can temporarily change HiDPI metrics. Drain only the
      // already-running capture before dispatching a real coordinate.
      let released = false;
      return {
        ready: snapshot ?? Promise.resolve(),
        finish(immediate) {
          if (released || stopped) return;
          released = true;
          if (--inputs) return;
          if (immediate) return settle();
          // Scroll snapping and compositor animations can continue after the
          // final wheel event. Restore the sharp still once paints go quiet,
          // with a deadline for pages that also contain continuous animation.
          const deadline = Date.now() + 500;
          const afterScroll = () => {
            const wait =
              Math.min(lastScrollPaint + BROWSER_FRAME_INTERVAL_MS, deadline) - Date.now();
            if (wait > 0) settleTimer = setTimeout(afterScroll, wait);
            else settle();
          };
          settleTimer = setTimeout(scrolling ? afterScroll : settle, BROWSER_FRAME_INTERVAL_MS);
        }
      };
    },
    async refresh(onlyIfStale) {
      const revision = options.surfaceRevision?.();
      if (
        stopped ||
        inputs ||
        options.inputActive?.() ||
        (onlyIfStale && revision !== undefined && revision === publishedRevision)
      )
        return;
      clearTimeout(settleTimer);
      if (motion) settle();
      else {
        pending = { refresh: true, revision };
        deliver();
      }
      await snapshot;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(settleTimer);
      resetPending();
      abandonSnapshot?.();
      page.off('framenavigated', onNavigate);
      page.off('domcontentloaded', onDocument);
      cdp.off('Page.screencastFrame', onFrame);
      await cdp.send('Page.stopScreencast').catch(() => undefined);
      if (!options.cdpSession) await cdp.detach().catch(() => undefined);
    }
  };
}
