import { BrowserWindow, Menu, screen } from 'electron';
import {
  desktopCompanionCommandSchema,
  desktopCompanionHitRegionsSchema,
  type DesktopCompanionHitRegions,
  type DesktopCompanionPreferences,
  type DesktopCompanionMenuAction,
  type DesktopCompanionState
} from '@keeco/contracts';
import { companionAnchor, companionBounds, COMPANION_SMALL } from './companion-window-geometry.js';
import { desktopText, type DesktopLanguage } from './localization.js';
import { HOST_IPC } from './protocol.js';

/** Presentation only. This window shares the main renderer's authenticated backend. */
export class CompanionWindow {
  window: BrowserWindow | null = null;
  private disposed = false;
  private hitRegions: DesktopCompanionHitRegions = [];
  // The host polls so click-through recovery never depends on renderer events;
  // the rate adapts — fast while the cursor is inside (or near) the window or an
  // interaction is active, slow once the pointer has moved away.
  private static readonly pollNearMs = 50;
  private static readonly pollAwayMs = 200;
  private static readonly pollMarginPx = 64;
  private mouseCheck: ReturnType<typeof setTimeout> | undefined;
  private ignoringMouse = true;
  setHitRegions(value: unknown) {
    this.hitRegions = desktopCompanionHitRegionsSchema.parse(value);
    this.updateMousePassthrough();
  }
  private updateMousePassthrough = () => {
    const window = this.window;
    if (this.disposed || !window || window.isDestroyed() || !window.isVisible()) return;
    const bounds = window.getContentBounds();
    const cursor = screen.getCursorScreenPoint();
    // Browser zoom changes CSS pixels; native coordinates are display-independent pixels.
    const zoom = window.webContents.getZoomFactor();
    const x = (cursor.x - bounds.x) / zoom;
    const y = (cursor.y - bounds.y) / zoom;
    const interactive =
      this.drag ||
      this.dismissMenu ||
      this.hitRegions.some(
        (region) =>
          x >= region.x &&
          x < region.x + region.width &&
          y >= region.y &&
          y < region.y + region.height
      );
    const ignore = !interactive;
    if (ignore !== this.ignoringMouse) {
      this.ignoringMouse = ignore;
      window.setIgnoreMouseEvents(ignore, { forward: true });
    }
    const margin = CompanionWindow.pollMarginPx / zoom;
    return (
      !!this.drag ||
      !!this.dismissMenu ||
      (x >= -margin &&
        y >= -margin &&
        x < bounds.width / zoom + margin &&
        y < bounds.height / zoom + margin)
    );
  };
  private stopMouseChecks = () => {
    if (this.mouseCheck) clearTimeout(this.mouseCheck);
    this.mouseCheck = undefined;
  };
  private scheduleMouseCheck = (near: boolean | undefined) => {
    if (this.disposed || !this.window || this.window.isDestroyed() || !this.window.isVisible())
      return;
    const delay = near ? CompanionWindow.pollNearMs : CompanionWindow.pollAwayMs;
    this.mouseCheck = setTimeout(() => {
      this.scheduleMouseCheck(this.updateMousePassthrough());
    }, delay);
    this.mouseCheck.unref();
  };
  private quiet = true;
  private placementRevision = 0;
  private moved?: ReturnType<typeof setTimeout>;
  private writes = Promise.resolve();
  private drag: { x: number; y: number; bounds: Electron.Rectangle } | undefined;
  private dismissMenu: (() => void) | undefined;
  constructor(
    private prefs: DesktopCompanionPreferences,
    private readonly options: {
      origin: string;
      language(): DesktopLanguage;
      preload: string;
      save(prefs: DesktopCompanionPreferences): Promise<void>;
      changed(state: DesktopCompanionState): void;
      open(route: string): void;
      failed(): void;
    }
  ) {
    screen.on('display-removed', this.reposition);
    screen.on('display-metrics-changed', this.reposition);
  }
  snapshot(): DesktopCompanionState {
    return { enabled: this.prefs.enabled, quiet: this.quiet };
  }
  applyNotificationPolicy(quiet: boolean) {
    if (this.quiet === quiet) return;
    this.quiet = quiet;
    this.publish();
  }
  async consumeLegacyQuiet() {
    if (this.prefs.quiet) await this.persist({ quiet: false });
  }
  showMenu(): Promise<DesktopCompanionMenuAction | null> {
    const window = this.window;
    if (this.disposed || !window || window.isDestroyed() || !this.prefs.enabled)
      return Promise.resolve(null);
    this.dismissMenu?.();
    window.focus();
    const language = this.options.language();
    return new Promise((resolve) => {
      const items: { id: DesktopCompanionMenuAction; label: string }[] = [
        { id: 'open', label: desktopText('打开会话', language) },
        { id: 'settings', label: desktopText('常驻会话设置', language) },
        { id: 'hide', label: desktopText('隐藏KeeCo', language) }
      ];
      let selected: DesktopCompanionMenuAction | null = null;
      const menu = Menu.buildFromTemplate(
        items.map((item) => ({
          ...item,
          click: () => {
            selected = item.id;
          }
        }))
      );
      const dismiss = () => {
        menu.closePopup(window);
        resolve(null);
      };
      this.dismissMenu = dismiss;
      this.updateMousePassthrough();
      menu.popup({
        window,
        callback: () => {
          if (this.dismissMenu === dismiss) this.dismissMenu = undefined;
          this.updateMousePassthrough();
          resolve(selected);
        }
      });
    });
  }
  private publish() {
    const state = this.snapshot();
    this.window?.webContents.send(HOST_IPC.companionChanged, state);
    this.options.changed(state);
  }
  private persist(patch: Partial<DesktopCompanionPreferences>) {
    const write = this.writes
      .catch(() => {})
      .then(async () => {
        const next = { ...this.prefs, ...patch };
        await this.options.save(next);
        this.prefs = next;
      });
    this.writes = write;
    return write;
  }
  private area() {
    return this.prefs.anchor
      ? screen.getDisplayNearestPoint(this.prefs.anchor).workArea
      : screen.getPrimaryDisplay().workArea;
  }
  private reposition = () => {
    this.drag = undefined;
    this.placementRevision++;
    if (this.moved) clearTimeout(this.moved);
    if (this.disposed || !this.window || this.window.isDestroyed()) return;
    const area = this.area();
    const anchor = this.prefs.anchor ?? {
      x: area.x + area.width - COMPANION_SMALL.width,
      y: area.y + area.height - 180
    };
    const next = companionBounds(anchor, area);
    const current = this.window.getBounds();
    if (
      current.x !== next.x ||
      current.y !== next.y ||
      current.width !== next.width ||
      current.height !== next.height
    )
      this.window.setBounds(next, false);
  };
  async start() {
    if (this.prefs.enabled) await this.show();
  }
  private async show() {
    if (this.disposed) return;
    if (!this.window || this.window.isDestroyed()) {
      const window = new BrowserWindow({
        ...COMPANION_SMALL,
        show: false,
        frame: false,
        transparent: true,
        // KeeCo clamps this frameless accessory to the display's work area itself.
        // Bypass AppKit's additional frame constraint, which otherwise relocates it
        // after setBounds (for example beside the Stage Manager strip).
        ...(process.platform === 'darwin'
          ? { type: 'panel', hiddenInMissionControl: true, enableLargerThanScreen: true }
          : {}),
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        maximizable: false,
        fullscreenable: false,
        hasShadow: false,
        title: 'KeeCo',
        webPreferences: {
          preload: this.options.preload,
          additionalArguments: ['--keeco-companion-window'],
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          nodeIntegrationInWorker: false,
          webviewTag: false,
          spellcheck: false,
          // Hidden windows do not need animation or status polling.
          backgroundThrottling: true,
          webSecurity: true,
          allowRunningInsecureContent: false
        }
      });
      this.window = window;
      this.hitRegions = [];
      this.ignoringMouse = true;
      window.setIgnoreMouseEvents(true, { forward: true });
      window.on('show', () => {
        this.stopMouseChecks();
        // Poll even while click-through: recovery must not depend on renderer mouse events.
        this.scheduleMouseCheck(this.updateMousePassthrough());
      });
      window.on('hide', this.stopMouseChecks);
      window.on('closed', this.stopMouseChecks);
      window.webContents.on('did-start-loading', () => {
        this.hitRegions = [];
        this.updateMousePassthrough();
      });
      window.on('close', (event) => {
        if (this.disposed) return;
        event.preventDefault();
        void this.command({ action: 'hide' }).catch(this.options.failed);
      });
      // macOS/Windows emit will-move only for native user drags. A programmatic
      // setBounds can emit move asynchronously, after a synchronous guard resets.
      // Feeding those notifications back into positioning causes repeated snapping.
      window.on('will-move', () => {
        if (this.disposed) return;
        const revision = ++this.placementRevision;
        if (this.moved) clearTimeout(this.moved);
        this.moved = setTimeout(() => {
          if (this.disposed || window.isDestroyed() || revision !== this.placementRevision) return;
          const bounds = window.getBounds();
          const area = screen.getDisplayMatching(bounds).workArea;
          void this.persist({ anchor: companionAnchor(bounds, area) })
            .then(() => {
              // A newer placement takes precedence over a slow save.
              if (revision === this.placementRevision) this.reposition();
            })
            .catch(this.options.failed);
        }, 300);
      });
      window.webContents.on('render-process-gone', () => {
        window.hide();
        this.options.failed();
      });
      // Internal full-page navigation belongs to the main window; this surface stays compact.
      window.webContents.on('will-navigate', (event, url) => {
        if (url !== `${this.options.origin}/companion-widget`) event.preventDefault();
      });
      this.reposition();
      await window.loadURL(`${this.options.origin}/companion-widget`);
    } else if (this.window.webContents.isCrashed()) {
      await this.window.loadURL(`${this.options.origin}/companion-widget`);
    }
    if (this.disposed || !this.prefs.enabled) return;
    this.reposition();
    this.window.showInactive();
    this.publish();
  }
  async command(value: unknown): Promise<DesktopCompanionState> {
    const command = desktopCompanionCommandSchema.parse(value);
    if (this.disposed) throw new Error('companion_window_closed');
    switch (command.action) {
      case 'drag': {
        const window = this.window;
        if (!window || window.isDestroyed() || !this.prefs.enabled) break;
        if (command.phase === 'start') {
          this.placementRevision++;
          if (this.moved) clearTimeout(this.moved);
          this.drag = { x: command.x, y: command.y, bounds: window.getBounds() };
          this.updateMousePassthrough();
          return this.snapshot();
        }
        const drag = this.drag;
        if (!drag) return this.snapshot();
        if (command.phase === 'cancel') {
          this.drag = undefined;
          window.setBounds(drag.bounds, false);
          this.updateMousePassthrough();
          return this.snapshot();
        }
        const area = screen.getDisplayNearestPoint({
          x: Math.round(command.x),
          y: Math.round(command.y)
        }).workArea;
        const bounds = {
          ...drag.bounds,
          x: Math.round(
            Math.max(
              area.x,
              Math.min(drag.bounds.x + command.x - drag.x, area.x + area.width - drag.bounds.width)
            )
          ),
          y: Math.round(
            Math.max(
              area.y,
              Math.min(
                drag.bounds.y + command.y - drag.y,
                area.y + area.height - drag.bounds.height
              )
            )
          )
        };
        window.setBounds(bounds, false);
        if (command.phase === 'end') {
          this.drag = undefined;
          this.updateMousePassthrough();
          try {
            await this.persist({ anchor: companionAnchor(bounds, area) });
          } catch (error) {
            this.reposition();
            throw error;
          }
        }
        return this.snapshot();
      }
      case 'show':
        await this.persist({ enabled: true });
        await this.show();
        break;
      case 'hide':
        await this.persist({ enabled: false });
        this.window?.hide();
        this.reposition();
        break;
      case 'open':
        this.options.open(command.route);
        break;
      case 'move': {
        const bounds = this.window?.getBounds();
        if (!bounds) break;
        const area = screen.getDisplayMatching(bounds).workArea;
        const anchor = companionAnchor(bounds, area);
        if (command.direction === 'left') anchor.x = area.x;
        if (command.direction === 'right') anchor.x = area.x + area.width - COMPANION_SMALL.width;
        if (command.direction === 'up') anchor.y -= 32;
        if (command.direction === 'down') anchor.y += 32;
        await this.persist({ anchor });
        this.reposition();
        break;
      }
    }
    this.publish();
    return this.snapshot();
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopMouseChecks();
    this.dismissMenu?.();
    this.dismissMenu = undefined;
    if (this.moved) clearTimeout(this.moved);
    screen.removeListener('display-removed', this.reposition);
    screen.removeListener('display-metrics-changed', this.reposition);
    this.window?.destroy();
    this.window = null;
  }
}
