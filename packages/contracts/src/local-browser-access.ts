// Compatibility with existing desktop bootstrap IPC clients.
export type LocalHostProofPurpose = 'desktop-session';

export const LOCAL_HOST_STARTUP_MESSAGE = 'local-startup';
export type LocalHostStartupStage =
  | 'module-load-start'
  | 'local-data'
  | 'builtin-apps'
  | 'builtin-apps-progress';

/** i/n progress inside one stage; only meaningful for `builtin-apps-progress`. */
export interface LocalHostStartupProgress {
  readonly current: number;
  readonly total: number;
}

export interface LocalHostStartupEvent {
  readonly stage: LocalHostStartupStage;
  readonly progress?: LocalHostStartupProgress;
}

function readStartupProgress(value: unknown): LocalHostStartupProgress | undefined {
  if (value === null || typeof value !== 'object' || !('current' in value) || !('total' in value))
    return undefined;
  const { current, total } = value as { current: unknown; total: unknown };
  return typeof current === 'number' &&
    Number.isSafeInteger(current) &&
    current >= 1 &&
    typeof total === 'number' &&
    Number.isSafeInteger(total) &&
    total >= current
    ? { current, total }
    : undefined;
}

export function readLocalHostStartupStage(message: unknown): LocalHostStartupEvent | null {
  if (
    message === null ||
    typeof message !== 'object' ||
    !('type' in message) ||
    message.type !== LOCAL_HOST_STARTUP_MESSAGE ||
    !('stage' in message)
  ) {
    return null;
  }
  const stage = message.stage;
  if (stage === 'local-data' || stage === 'builtin-apps' || stage === 'module-load-start')
    return { stage };
  if (stage === 'builtin-apps-progress') {
    // A progress frame without a usable i/n payload carries no new information.
    const progress = readStartupProgress('progress' in message ? message.progress : undefined);
    return progress ? { stage, progress } : null;
  }
  return null;
}
