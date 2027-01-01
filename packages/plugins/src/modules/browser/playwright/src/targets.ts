/**
 * Target registry and surface revisions.
 *
 * `targetRef` values are opaque tokens THIS module mints during observation;
 * models can only quote refs a prior observation handed out. Every ref binds
 * to a semantic element descriptor (role/name-first) inside one frame, at one
 * surface revision. Frame identity is by live object reference, re-snapshotted
 * at each observation: any topology change (navigation, iframe attach/detach,
 * popup open/close, viewport resize) bumps the surface revision, and a frame
 * that navigated or detached loses its snapshot token — so actions quoting an
 * older observation are refused `observation_stale` and refs whose frame is
 * gone are refused `target_changed` — never guessed. Token death is
 * per-frame: a sibling iframe settling late must not invalidate a stable
 * frame's refs.
 *
 * Revision never claims the DOM is frozen: dynamic pages re-resolve
 * the locator at action time; ambiguity is surfaced as a precise error, not
 * an arbitrary pick.
 */

import type { Frame, Page } from 'playwright';
import { interactionError } from '@keeco/interaction-contracts';
import type { InteractionError, ObservedTarget } from '@keeco/interaction-contracts';

/** Bounded element registry — refs beyond this count evict oldest-first. */
export const TARGET_REGISTRY_MAX = 512;

/**
 * Semantic element descriptor: how an element is located. Role/name-first
 * per §10.2; `stableFallback` is a provider-recorded id/data-testid captured
 * at observation time — never a selector the model supplied.
 */
export interface ElementDescriptor {
  /** Frame token the owning frame was snapshotted under. */
  readonly frameToken: number;
  readonly role: string;
  readonly name?: string;
  /** Provider-computed structural CSS path (bounded depth), capture-time. */
  readonly structuralPath?: string;
  /** Provider-recorded stable selector (id/data-testid), capture-time. */
  readonly stableFallback?: string;
}

export interface TargetEntry {
  readonly targetRef: string;
  readonly descriptor: ElementDescriptor;
  /** Surface revision at capture — actions must quote it exactly. */
  readonly revision: number;
}

/** Surface target = one frame of one page (tabs and iframes both land here). */
export interface SurfaceTarget {
  readonly page: Page;
  readonly frame: Frame;
  readonly frameToken: number;
}

export type TargetResolution =
  | { resolved: true; element: TargetEntry; surface: SurfaceTarget }
  | { resolved: false; error: InteractionError };

let refCounter = 0;
let frameTokenCounter = 0;
function nextRef(): string {
  refCounter += 1;
  return `t${refCounter.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Stable, field-order-independent identity of one element descriptor. */
function descriptorKey(descriptor: ElementDescriptor): string {
  return JSON.stringify(descriptor, [
    'frameToken',
    'role',
    'name',
    'structuralPath',
    'stableFallback'
  ] as (keyof ElementDescriptor)[]);
}

/**
 * Per-session registry. One instance per activation; dispose with the
 * browser context.
 */
export class TargetRegistry {
  private readonly elements = new Map<string, TargetEntry>();
  /**
   * Descriptor-keyed view for ref reuse: re-observing an
   * unchanged page must hand back the refs the previous observation already
   * minted, so repeated observations neither grow nor churn the bounded
   * registry — a "page unchanged" receipt stays honestly quotable.
   */
  private readonly byDescriptor = new Map<string, TargetEntry>();
  private readonly frames = new Map<number, SurfaceTarget>();
  private surfaceRevision = 1;
  transformRevision = 1;
  /**
   * Revision the current frame snapshot (and every element minted inside it)
   * is bound to. Pinned at snapshotFrames() so a mid-observation bump cannot
   * leave entries registered at a revision newer than the observation that
   * quotes them (A06 consistency).
   */
  private pinnedSnapshotRevision = 1;
  private readonly wiredPages = new Set<Page>();

  constructor(
    public page: Page,
    private onTopologyChange?: () => void,
    trackContextPages = true
  ) {
    this.wirePage(page);
    if (trackContextPages)
      page.context().on('page', (opened) => {
        this.wirePage(opened);
        this.bump();
      });
  }

  /** Revision-bump events for one page. Every topology change is visible. */
  private wirePage(page: Page): void {
    if (this.wiredPages.has(page)) return;
    this.wiredPages.add(page);
    page.on('framenavigated', (frame) => this.invalidateFrame(frame));
    page.on('frameattached', () => this.bump());
    page.on('framedetached', (frame) => this.invalidateFrame(frame));
    page.on('crash', () => this.bump());
    page.on('close', () => {
      this.wiredPages.delete(page);
      this.bump();
    });
  }

  selectPage(page: Page): void {
    this.wirePage(page);
    this.page = page;
    this.noteViewportChanged();
  }

  /** Viewport/DPI changes invalidate coordinate transforms. */
  noteViewportChanged(): void {
    this.transformRevision = ++this.surfaceRevision;
  }

  /** Monotonic surface revision — the number observations quote. */
  get revision(): number {
    return this.surfaceRevision;
  }

  /** Revision bound to the current frame snapshot (what an observation quotes). */
  get snapshotRevision(): number {
    return this.pinnedSnapshotRevision;
  }

  invalidateContent() {
    this.bump();
  }

  private bump(): void {
    this.surfaceRevision += 1;
    this.onTopologyChange?.();
  }

  /**
   * One frame changed content identity (navigated or detached): only ITS
   * snapshot token dies. A late-loading sibling iframe must not invalidate
   * unrelated frames' tokens — the token map is per-frame, not global, so
   * refs into a stable frame keep resolving while its Frame object lives.
   */
  private invalidateFrame(frame: Frame): void {
    for (const [token, surface] of this.frames) {
      if (surface.frame === frame) this.frames.delete(token);
    }
    if (frame === this.page.mainFrame()) this.transformRevision = this.surfaceRevision + 1;
    this.bump();
  }

  /**
   * Snapshot the session's live frames (called during observation). Frames
   * that survive the walk KEEP their tokens: a re-snapshot by a concurrent
   * observer must not invalidate the actor's element refs — the 2026-10-16
   * S5 takeover run caught the old clear-and-remint doing exactly that (the
   * scenario script polled observe every ~2s while the model worked, and
   * every act, quoting an observation seconds old, died as "owning frame is
   * gone"; the session page polls the same endpoint, so any watching user
   * would wedge the agent identically). Token death belongs to the frame's
   * own navigation/detach (invalidateFrame) or its page closing; frames new
   * to the walk get fresh tokens; tokens of frames that left the walk die
   * here. The snapshot pins the revision every element minted in this
   * observation binds to — a bump racing the walk invalidates frame tokens,
   * but never leaves entries at a revision newer than their own observation.
   */
  snapshotFrames(): void {
    this.pinnedSnapshotRevision = this.surfaceRevision;
    this.refreshFrames();
  }

  refreshFrames(): void {
    const live = new Set<Frame>();
    for (const page of this.sessionPages()) {
      for (const frame of page.frames()) {
        live.add(frame);
        const survives = [...this.frames.values()].some((surface) => surface.frame === frame);
        if (survives) continue;
        frameTokenCounter += 1;
        this.frames.set(frameTokenCounter, { page, frame, frameToken: frameTokenCounter });
      }
    }
    for (const [token, surface] of this.frames) {
      if (!live.has(surface.frame)) this.frames.delete(token);
    }
  }

  private sessionPages(): Page[] {
    return this.wiredPages.size > 0 ? [...this.wiredPages] : [];
  }

  /** All snapshotted frame surfaces (tabs and iframes) for observation. */
  listSurfaces(): SurfaceTarget[] {
    return [...this.frames.values()];
  }

  /**
   * Mint an element ref bound to a descriptor at the current revision.
   * Re-registering the SAME descriptor at the SAME snapshot revision returns
   * the existing entry verbatim: an unchanged page observed twice quotes one
   * stable ref per element (never a fresh alias per poll), and the registry
   * does not grow with observation count. A revision bump always mints fresh
   * — refs and the observation quoting them must agree.
   */
  registerElement(descriptor: ElementDescriptor, revision = this.snapshotRevision): TargetEntry {
    const key = descriptorKey(descriptor);
    const reusable = this.byDescriptor.get(key);
    if (reusable && reusable.revision === revision && this.elements.has(reusable.targetRef)) {
      return reusable;
    }
    if (this.elements.size >= TARGET_REGISTRY_MAX) {
      const oldest = this.elements.keys().next().value;
      if (oldest !== undefined) {
        const oldestKey = descriptorKey(this.elements.get(oldest)!.descriptor);
        if (this.byDescriptor.get(oldestKey)?.targetRef === oldest)
          this.byDescriptor.delete(oldestKey);
        this.elements.delete(oldest);
      }
    }
    const entry: TargetEntry = {
      targetRef: nextRef(),
      descriptor,
      revision
    };
    this.elements.set(entry.targetRef, entry);
    if (!reusable || reusable.revision <= revision || !this.elements.has(reusable.targetRef))
      this.byDescriptor.set(key, entry);
    return entry;
  }

  /**
   * Resolve a model-quoted observed target against current state, at action
   * time. The refusal names the canonical lane: reobserve for stale
   * revisions and replaced targets alike — a fresh observation is the only
   * safe continuation either way.
   */
  resolve(target: ObservedTarget, currentObservationRevision: number): TargetResolution {
    const entry = this.elements.get(target.targetRef);
    if (!entry) {
      return {
        resolved: false,
        error: interactionError('target_changed', '目标引用已不再已知；请重新观察', false)
      };
    }
    if (target.revision !== currentObservationRevision)
      return {
        resolved: false,
        error: interactionError('observation_stale', '自观察以来界面已变化；请重新观察', false)
      };
    if (entry.revision > target.revision)
      return {
        resolved: false,
        error: interactionError('observation_stale', '元素在引用的观察之后才注册', false)
      };
    const surface = this.frames.get(entry.descriptor.frameToken);
    if (!surface || surface.page !== this.page || surface.frame.isDetached())
      return {
        resolved: false,
        error: interactionError(
          'target_changed',
          '所属帧已消失（导航或 iframe 切换）；请重新观察',
          false
        )
      };
    return { resolved: true, element: entry, surface };
  }

  dispose(): void {
    this.onTopologyChange = undefined;
    this.elements.clear();
    this.byDescriptor.clear();
    this.frames.clear();
    this.wiredPages.clear();
  }
}
