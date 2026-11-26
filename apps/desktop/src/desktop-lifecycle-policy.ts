/**
 * Pure coordination helpers for desktop power-state pausing and main-window
 * activity reporting. Kept Electron-free so Vitest can verify lock/suspend
 * ordering and deduplication rules directly.
 */

export type PowerPauseEvent = 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen';

export interface PowerMonitorPort {
  on(event: PowerPauseEvent, listener: () => void): unknown;
  removeListener(event: PowerPauseEvent, listener: () => void): unknown;
}

export interface WindowActivitySnapshot {
  visible: boolean;
  capturing: boolean;
}

export interface WindowActivityInput {
  windowVisible: boolean;
  windowMinimized: boolean;
  capturing: boolean;
  appHidden: boolean;
  paused: boolean;
  baseVisible?: boolean;
}

/**
 * Tracks OS suspend and lock-screen states independently so waking to a still
 * locked screen keeps background host timers paused until unlock completes.
 * Electron emits lock-screen/unlock-screen on macOS and Windows; Linux pause relies on suspend/resume.
 */
export class PowerPauseController {
  private suspended = false;
  private locked = false;

  isPaused(): boolean {
    return this.suspended || this.locked;
  }

  onSuspend(): boolean {
    return this.updateFlag('suspended', true);
  }

  onResume(): boolean {
    return this.updateFlag('suspended', false);
  }

  onLockScreen(): boolean {
    return this.updateFlag('locked', true);
  }

  onUnlockScreen(): boolean {
    return this.updateFlag('locked', false);
  }

  private updateFlag(flag: 'suspended' | 'locked', value: boolean): boolean {
    const wasPaused = this.isPaused();
    this[flag] = value;
    return wasPaused !== this.isPaused();
  }
}

export function bindPowerPauseHandlers(
  monitor: PowerMonitorPort,
  controller: PowerPauseController,
  onPauseChanged: (paused: boolean) => void
): () => void {
  const onSuspend = () => {
    if (controller.onSuspend()) onPauseChanged(true);
  };
  const onResume = () => {
    if (controller.onResume()) onPauseChanged(false);
  };
  const onLockScreen = () => {
    if (controller.onLockScreen()) onPauseChanged(true);
  };
  const onUnlockScreen = () => {
    if (controller.onUnlockScreen()) onPauseChanged(false);
  };

  monitor.on('suspend', onSuspend);
  monitor.on('resume', onResume);
  monitor.on('lock-screen', onLockScreen);
  monitor.on('unlock-screen', onUnlockScreen);

  return () => {
    monitor.removeListener('suspend', onSuspend);
    monitor.removeListener('resume', onResume);
    monitor.removeListener('lock-screen', onLockScreen);
    monitor.removeListener('unlock-screen', onUnlockScreen);
  };
}

export function computeWindowActivity(input: WindowActivityInput): WindowActivitySnapshot {
  const baseVisible = input.baseVisible ?? (input.windowVisible && !input.windowMinimized);
  return {
    visible: baseVisible && !input.appHidden && !input.paused,
    capturing: input.capturing
  };
}

/**
 * Suppresses duplicate windowActivityChanged IPC emissions when OS focus
 * changes without affecting visibility, and freezes visible changes during
 * power pause while still propagating capturing state transitions.
 */
export class WindowActivityTracker {
  private lastEmitted: WindowActivitySnapshot | null = null;

  reset(): void {
    this.lastEmitted = null;
  }

  nextEmission(input: WindowActivityInput): WindowActivitySnapshot | null {
    const next = computeWindowActivity(input);
    if (input.paused) {
      const capturingChanged =
        this.lastEmitted === null ? next.capturing : this.lastEmitted.capturing !== next.capturing;
      if (!capturingChanged) return null;
      return this.commit({ visible: false, capturing: next.capturing });
    }
    return this.commit(next);
  }

  pauseTransitionEmission(
    currentlyVisible: boolean,
    capturing: boolean
  ): WindowActivitySnapshot | null {
    if (this.lastEmitted !== null) {
      if (!this.lastEmitted.visible) return null;
    } else if (!currentlyVisible) {
      return null;
    }
    return this.commit({ visible: false, capturing });
  }

  private commit(snapshot: WindowActivitySnapshot): WindowActivitySnapshot | null {
    if (
      this.lastEmitted !== null &&
      this.lastEmitted.visible === snapshot.visible &&
      this.lastEmitted.capturing === snapshot.capturing
    ) {
      return null;
    }
    this.lastEmitted = snapshot;
    return snapshot;
  }
}
