import { newEntityId } from '@keeco/ids';
import type {
  BrowserActivity,
  BrowserPageAction,
  BrowserPageTab,
  ObservedTarget
} from '@keeco/interaction-contracts';
import type { Dialog, Page } from 'playwright';
import type { TargetRegistry } from './targets.js';

interface PageEntry {
  id: string;
  title: string;
  media?: BrowserPageTab['media'];
  mediaRead?: Promise<void>;
  mediaReadAt?: number;
  opener?: Page;
  activity?: { value: BrowserActivity; at: number; running: boolean };
  pointer?: {
    point: { x: number; y: number };
    at: number;
    fence: number;
    transformRevision: number;
  };
  dialog?: { id: string; revision: number; native: Dialog; answering?: boolean };
}

/** Owns the resource's page selection and native dialogs. Metadata reads must work
 * while Chromium has suspended JavaScript in a dialog. */
export class BrowserPages {
  private selection = new AbortController();
  private selectionRevision: number;
  get selectionSignal() {
    return this.selection.signal;
  }

  private readonly entries = new Map<Page, PageEntry>();
  private readonly listeners = new Set<(page: Page) => void>();
  private readonly selectionGuards = new Set<() => void>();
  private readonly popupOpeners = new WeakMap<AbortSignal, Page>();

  constructor(
    private readonly registry: TargetRegistry,
    trackContext: boolean,
    private readonly onSelect: () => void,
    private readonly onEmpty: () => void,
    private readonly backgroundWindows = false,
    private readonly audible?: (page: Page) => Promise<boolean>
  ) {
    this.selectionRevision = registry.revision;
    const root = registry.page;
    this.add(root);
    if (trackContext) {
      root.context().on('page', (page) => this.add(page));
      // Only an opener's popup moves focus automatically. Independently created
      // pages stay in the switcher until a controller explicitly selects them.
      this.followPopups(root);
    }
  }

  private followPopups(page: Page) {
    page.on('popup', (popup) => {
      this.add(popup);
      const entry = this.entries.get(popup);
      if (!entry) return;
      entry.opener = page;
      if (this.registry.page === page) this.select(popup, page);
    });
  }

  private add(page: Page) {
    if (this.entries.has(page) || page.isClosed()) return;
    const entry: PageEntry = { id: newEntityId(), title: '' };
    this.entries.set(page, entry);
    if (this.entries.size > 1) this.followPopups(page);
    const updateTitle = () => {
      if (!entry.dialog)
        void page
          .title()
          .then((title) => {
            entry.title = title.slice(0, 200);
          })
          .catch(() => {});
    };
    page.on('domcontentloaded', updateTitle);
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        delete entry.media;
        entry.mediaReadAt = 0;
        for (const check of this.selectionGuards) check();
      }
    });
    page.on('dialog', (native) => {
      this.registry.invalidateContent();
      entry.dialog = { id: newEntityId(), revision: this.registry.revision, native };
      for (const notify of this.listeners) notify(page);
    });
    page.once('close', () => {
      this.entries.delete(page);
      if (this.registry.page !== page) return;
      const next =
        entry.opener && this.entries.has(entry.opener)
          ? entry.opener
          : [...this.entries.keys()].at(-1);
      if (next) this.select(next);
      else {
        this.selection.abort();
        this.onEmpty();
      }
    });
  }

  /** True only when `signal` aborted because `opener` itself opened a new popup. */
  isPopupFrom(signal: AbortSignal, opener: Page): boolean {
    return this.popupOpeners.get(signal) === opener;
  }

  private select(page: Page, popupFrom?: Page) {
    if (page === this.registry.page) return;
    const previous = this.selection;
    if (popupFrom) this.popupOpeners.set(previous.signal, popupFrom);
    previous.abort();
    this.selection = new AbortController();
    this.registry.selectPage(page);
    this.selectionRevision = this.registry.revision;
    for (const check of this.selectionGuards) check();
    this.onSelect();
  }

  /** A capture may follow its own new popups, never an unrelated or pre-existing tab.
   * Leaving that scope invalidates the borrow even if focus or navigation returns later. */
  borrowPopupScope() {
    const root = this.registry.page;
    const existing = new Set(this.entries.keys());
    const origin = new URL(root.url()).origin;
    let invalid = false;
    const inScope = () => {
      if (root.isClosed() || new URL(root.url()).origin !== origin) return false;
      let page = this.registry.page;
      while (page !== root) {
        if (page.isClosed() || existing.has(page)) return false;
        const url = page.url();
        // A new popup can briefly have no document before its first navigation commits.
        if (url !== 'about:blank' && new URL(url).origin !== origin) return false;
        const opener = this.entries.get(page)?.opener;
        if (!opener) return false;
        page = opener;
      }
      return true;
    };
    const check = () => {
      if (!inScope()) invalid = true;
    };
    this.selectionGuards.add(check);
    return {
      isCurrent() {
        check();
        return !invalid;
      },
      dispose: () => this.selectionGuards.delete(check)
    };
  }

  private target(id: string, kind: 'page' | 'dialog', revision: number): ObservedTarget {
    return { observationId: id, targetRef: kind + ':' + id, revision };
  }

  activity(kind: BrowserActivity['kind'], fence: number) {
    const page = this.registry.page;
    const entry = this.entries.get(page);
    const transformRevision = this.registry.transformRevision;
    const activity = {
      value: { kind, fence, transformRevision } as BrowserActivity,
      at: Date.now(),
      running: true
    };
    if (entry) entry.activity = activity;
    return {
      finish: () => {
        activity.running = false;
        activity.at = Date.now();
      },
      point: (point: { x: number; y: number }) => {
        if (
          entry?.activity !== activity ||
          this.registry.page !== page ||
          this.registry.transformRevision !== transformRevision
        )
          return;
        entry.pointer = { point, at: Date.now(), fence, transformRevision };
        activity.at = Date.now();
      }
    };
  }

  tabs(): BrowserPageTab[] {
    this.registry.refreshFrames();
    const surfaces = this.registry.listSurfaces();
    return [...this.entries].map(([page, entry]) => {
      const frame = surfaces.find((s) => s.frame === page.mainFrame());
      const pending = entry.dialog;
      return {
        targetRef: frame ? 'frame:' + frame.frameToken : 'page:' + entry.id,
        target: this.target(entry.id, 'page', this.selectionRevision),
        url: page.url().slice(0, 2048),
        title: entry.title,
        ...(entry.media ? { media: entry.media } : {}),
        active: page === this.registry.page,
        ...(entry.activity &&
        entry.activity.value.transformRevision === this.registry.transformRevision &&
        (entry.activity.running || Date.now() - entry.activity.at < 3000)
          ? {
              activity: {
                ...entry.activity.value,
                ...(entry.pointer &&
                entry.pointer.fence === entry.activity.value.fence &&
                entry.pointer.transformRevision === this.registry.transformRevision &&
                Date.now() - entry.pointer.at < 2500
                  ? { point: entry.pointer.point }
                  : {})
              }
            }
          : {}),
        ...(pending
          ? {
              dialog: {
                type: pending.native.type() as NonNullable<BrowserPageTab['dialog']>['type'],
                message: pending.native.message().slice(0, 2000),
                defaultValue: pending.native.defaultValue().slice(0, 2000),
                target: this.target(pending.id, 'dialog', pending.revision)
              }
            }
          : {})
      };
    });
  }

  /** Read player state without capturing frames, requesting media URLs or
   * changing playback. Each page has at most one read in flight. */
  async refreshMedia(): Promise<void> {
    await Promise.all(
      [...this.entries].map(async ([page, entry]) => {
        if (entry.dialog || Date.now() - (entry.mediaReadAt ?? 0) < 1500) return;
        entry.mediaRead ??= (async () => {
          const values = await Promise.all(
            page.frames().map((frame) =>
              frame
                .evaluate(() => {
                  const players = [...document.querySelectorAll('audio, video')]
                    .filter((node): node is HTMLMediaElement => node instanceof HTMLMediaElement)
                    .filter((player) => !player.paused && !player.ended && player.readyState >= 2);
                  return {
                    title: document.title,
                    video: players.some(
                      (player) => player instanceof HTMLVideoElement && player.videoWidth > 0
                    ),
                    audio: players.some(
                      (player) =>
                        !(player instanceof HTMLVideoElement && player.videoWidth > 0) &&
                        !player.muted &&
                        player.volume > 0
                    )
                  };
                })
                .catch(() => null)
            )
          );
          if (page.isClosed() || this.entries.get(page) !== entry) return;
          entry.media = {
            audio:
              values.some((value) => value?.audio) ||
              !!(await this.audible?.(page).catch(() => false)),
            video: values.some((value) => value?.video)
          };
          if (values[0]) entry.title = values[0].title.slice(0, 200);
          entry.mediaReadAt = Date.now();
        })().finally(() => {
          delete entry.mediaRead;
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          entry.mediaRead,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 800);
          })
        ]).finally(() => clearTimeout(timer));
      })
    );
  }

  async apply(action: BrowserPageAction): Promise<boolean> {
    const { target } = action;
    if (action.kind === 'switch_page') {
      if (target.revision !== this.selectionRevision) return false;
      const page = [...this.entries].find(([, entry]) => entry.id === target.observationId)?.[0];
      if (!page || page.isClosed() || target.targetRef !== 'page:' + target.observationId)
        return false;
      if (!this.backgroundWindows) await page.bringToFront();
      if (page.isClosed() || target.revision !== this.selectionRevision) return false;
      this.select(page);
      return true;
    }
    const entry = this.entries.get(this.registry.page);
    const pending = entry?.dialog;
    if (
      !entry ||
      !pending ||
      pending.answering ||
      target.revision !== pending.revision ||
      target.targetRef !== 'dialog:' + pending.id ||
      target.observationId !== pending.id
    )
      return false;
    if (
      action.promptText !== undefined &&
      (pending.native.type() !== 'prompt' || action.decision !== 'accept')
    )
      return false;
    pending.answering = true;
    try {
      if (action.decision === 'accept') await pending.native.accept(action.promptText);
      else await pending.native.dismiss();
    } finally {
      pending.answering = false;
    }
    if (entry.dialog === pending) delete entry.dialog;
    this.registry.invalidateContent();
    return true;
  }

  get blocked() {
    return !!this.entries.get(this.registry.page)?.dialog;
  }

  /** A browser input can open a modal before the driver call returns. Release
   * the caller so the current controller can answer it through the normal lane. */
  async untilDialog<T>(page: Page, work: () => Promise<T>, interrupted: () => T): Promise<T> {
    if (this.entries.get(page)?.dialog) return interrupted();
    let notify!: (opened: Page) => void;
    const modal = new Promise<T>((resolve, reject) => {
      notify = (opened) => {
        if (opened === page) {
          try {
            resolve(interrupted());
          } catch (error) {
            reject(error);
          }
        }
      };
      this.listeners.add(notify);
    });
    try {
      return await Promise.race([modal, work()]);
    } finally {
      this.listeners.delete(notify);
    }
  }
}
