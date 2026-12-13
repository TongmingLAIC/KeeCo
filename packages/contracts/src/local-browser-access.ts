// Compatibility with existing desktop bootstrap IPC clients.
export type LocalHostProofPurpose = 'desktop-session';

export const LOCAL_HOST_STARTUP_MESSAGE = 'local-startup';
export type LocalHostStartupStage = 'local-data' | 'builtin-apps';

export function readLocalHostStartupStage(message: unknown): LocalHostStartupStage | null {
  if (
    message === null ||
    typeof message !== 'object' ||
    !('type' in message) ||
    message.type !== LOCAL_HOST_STARTUP_MESSAGE ||
    !('stage' in message)
  ) {
    return null;
  }
  return message.stage === 'local-data' || message.stage === 'builtin-apps' ? message.stage : null;
}

export const LOCAL_HOST_STARTUP_FAILURE = 'local-startup-failure';

const startupFailures = [
  'local_data_in_use',
  'local_disk_full',
  'local_data_readonly',
  'local_data_newer',
  'local_data_check_failed',
  'local_data_upgrade_failed',
  'local_key_locked',
  'local_key_unavailable',
  'local_port_in_use'
] as const;

export type LocalHostStartupFailure = (typeof startupFailures)[number];

/** Only fixed reasons may leave the child. Exceptions can contain paths and credentials. */
export function readLocalHostStartupFailure(message: unknown): LocalHostStartupFailure | null {
  if (
    !message ||
    typeof message !== 'object' ||
    !('type' in message) ||
    message.type !== LOCAL_HOST_STARTUP_FAILURE ||
    !('code' in message)
  )
    return null;
  return startupFailures.find((code) => code === message.code) ?? null;
}
