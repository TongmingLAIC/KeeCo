import type { AppUpdater, UpdateInfo } from 'electron-updater';
import type { DesktopUpdateSnapshot } from './protocol.js';
import type { MacStoreUpdatePort, ManualUpdatePort } from './manual-update.js';

type UserUpdatePort = ManualUpdatePort | MacStoreUpdatePort;

export type UpdatePort = Pick<
  AppUpdater,
  'on' | 'checkForUpdates' | 'downloadUpdate' | 'quitAndInstall'
>;

/** Host-owned state; the renderer can request actions, never supply a URL or path. */
export class DesktopUpdateController {
  private state: DesktopUpdateSnapshot;
  private busy = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private manualRelease: Awaited<ReturnType<UserUpdatePort['check']>> = null;
  private savedInstaller: { url: string; sha256: string; reveal: () => Promise<void> } | null =
    null;

  constructor(
    currentVersion: string,
    private readonly updater: UpdatePort | null,
    private readonly changed: (state: DesktopUpdateSnapshot) => void,
    private readonly confirmDownloaded: (state: DesktopUpdateSnapshot) => Promise<boolean>,
    private readonly prepareInstall: () => Promise<void>,
    private readonly recoverInstall: () => Promise<void>,
    disabledReason: string | null = null,
    private readonly manual: UserUpdatePort | null = null
  ) {
    this.state = {
      phase: updater || manual ? 'idle' : 'disabled',
      mode: manual ? ('store' in manual ? 'store' : 'manual') : 'automatic',
      ...(manual && 'store' in manual && { store: manual.store }),
      currentVersion,
      version: null,
      percent: 0,
      error: manual ? null : disabledReason,
      retry: null
    };
    if (!updater) return;
    updater.on('update-available', (info: UpdateInfo) =>
      this.set({
        phase: 'available',
        version: info.version,
        percent: 0,
        notes: typeof info.releaseNotes === 'string' ? info.releaseNotes.slice(0, 2000) : null
      })
    );
    updater.on('update-not-available', () =>
      this.set({ phase: 'idle', version: null, percent: 0, notes: null })
    );
    updater.on('download-progress', (info) =>
      this.set({
        phase: 'downloading',
        percent: Math.max(0, Math.min(100, Number.isFinite(info.percent) ? info.percent : 0))
      })
    );
    updater.on('update-downloaded', (info) =>
      this.set({ phase: 'downloaded', version: info.version, percent: 100 })
    );
    // Operational promises handle errors; this listener also prevents EventEmitter's
    // unhandled error behavior, including asynchronous native installer failures.
    updater.on('error', () => {
      if (this.state.phase === 'installing') {
        void this.recoverInstall()
          .catch(() => undefined)
          .finally(() => this.fail('update_install_failed', 'install'));
      }
    });
  }

  snapshot(): DesktopUpdateSnapshot {
    return { ...this.state };
  }

  start(): void {
    if ((!this.updater && !this.manual) || this.timer || this.stopped) return;
    void this.check();
    this.timer = setInterval(
      () => {
        void this.check();
      },
      this.manual ? 30 * 60 * 1000 : 4 * 60 * 60 * 1000
    );
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async check(): Promise<DesktopUpdateSnapshot> {
    if (
      (!this.updater && !this.manual) ||
      this.busy ||
      this.stopped ||
      ['downloaded', 'installing'].includes(this.state.phase) ||
      (this.state.phase === 'error' && this.state.retry !== 'check')
    )
      return this.snapshot();
    this.busy = true;
    this.set({ phase: 'checking', version: null, notes: null, error: null, retry: null });
    try {
      if (this.manual) {
        this.manualRelease = await this.manual.check(this.state.currentVersion);
        if (
          !this.manualRelease ||
          !('sha256' in this.manualRelease) ||
          this.manualRelease.url !== this.savedInstaller?.url ||
          this.manualRelease.sha256 !== this.savedInstaller?.sha256
        )
          this.savedInstaller = null;
        this.set({
          phase: this.manualRelease ? 'available' : 'idle',
          version: this.manualRelease?.version ?? null,
          notes: this.manualRelease?.notes ?? null,
          appImage:
            !!this.manualRelease &&
            'url' in this.manualRelease &&
            this.manualRelease.url.endsWith('.AppImage'),
          percent: this.savedInstaller ? 100 : 0
        });
      } else {
        await this.updater!.checkForUpdates();
      }
    } catch {
      this.fail('update_check_failed', 'check');
    } finally {
      this.busy = false;
    }
    return this.snapshot();
  }

  async download(): Promise<DesktopUpdateSnapshot> {
    if (
      (!this.updater && !this.manual) ||
      this.busy ||
      this.stopped ||
      !(
        this.state.phase === 'available' ||
        (this.state.phase === 'error' && this.state.retry === 'download')
      )
    )
      return this.snapshot();
    this.busy = true;
    try {
      if (this.savedInstaller) {
        await this.savedInstaller.reveal();
        return this.snapshot();
      }
      this.set({
        phase: this.state.store ? 'checking' : 'downloading',
        percent: 0,
        error: null,
        retry: null
      });
      if (this.manual) {
        if (!this.manualRelease) throw new Error('update_unavailable');
        if ('open' in this.manualRelease) await this.manualRelease.open();
        else if ('download' in this.manual) {
          const reveal = await this.manual.download(this.manualRelease, (percent) => {
            if (percent !== this.state.percent) this.set({ percent });
          });
          this.savedInstaller = {
            url: this.manualRelease.url,
            sha256: this.manualRelease.sha256,
            reveal
          };
        } else throw new Error('update_unavailable');
        this.set({ phase: 'available', percent: 100 });
        if (this.savedInstaller && (await this.confirmReady())) await this.savedInstaller.reveal();
      } else {
        await this.updater!.downloadUpdate();
      }
    } catch {
      this.savedInstaller = null;
      this.fail('update_download_failed', 'download');
    } finally {
      this.busy = false;
    }
    const result = this.snapshot();
    return result.phase === 'downloaded' ? this.install() : result;
  }

  private async confirmReady(): Promise<boolean> {
    if (this.stopped) return false;
    const confirmed = await this.confirmDownloaded(this.snapshot()).catch(() => false);
    return confirmed && !this.stopped;
  }

  async install(): Promise<DesktopUpdateSnapshot> {
    if (
      !this.updater ||
      this.busy ||
      this.stopped ||
      !(
        this.state.phase === 'downloaded' ||
        (this.state.phase === 'error' && this.state.retry === 'install')
      )
    )
      return this.snapshot();
    this.busy = true;
    try {
      if (!(await this.confirmReady())) return this.snapshot();
      this.set({ phase: 'installing', error: null, retry: null });
      await this.prepareInstall();
      this.updater.quitAndInstall(false, true);
    } catch {
      await this.recoverInstall().catch(() => undefined);
      this.fail('update_install_failed', 'install');
    } finally {
      this.busy = false;
    }
    return this.snapshot();
  }

  private fail(error: string, retry: 'check' | 'download' | 'install'): void {
    this.set({ phase: 'error', error, retry });
  }
  private set(patch: Partial<DesktopUpdateSnapshot>): void {
    this.state = { ...this.state, ...patch };
    this.changed(this.snapshot());
  }
}
