import { readNativeBridgeCarrier } from '@keeco/contracts/mobile-native-bridge';

export function watchMobileSessionChanges(
  refresh: () => void,
  intervalMs: number,
  shouldWake: () => boolean = () => true
) {
  const carrier = readNativeBridgeCarrier();
  if (carrier?.changeHints !== true || typeof carrier.onEvent !== 'function') return;
  let timer: number | undefined;
  let nextRead = 0;
  const cancel = () => {
    window.clearTimeout(timer);
    timer = undefined;
  };
  const run = () => {
    cancel();
    if (document.visibilityState === 'hidden') return;
    nextRead = Date.now() + intervalMs;
    refresh();
  };
  let stop: () => void;
  try {
    stop = carrier.onEvent((event) => {
      if (
        event?.kind !== 'session.changed' ||
        timer !== undefined ||
        document.visibilityState === 'hidden' ||
        !shouldWake()
      )
        return;
      timer = window.setTimeout(run, Math.max(250, nextRead - Date.now()));
    });
    if (typeof stop !== 'function') return;
  } catch {
    return;
  }
  document.addEventListener('visibilitychange', cancel);
  window.addEventListener('keeco:mobile-session-changed', run);
  return () => {
    cancel();
    document.removeEventListener('visibilitychange', cancel);
    window.removeEventListener('keeco:mobile-session-changed', run);
    stop();
  };
}
