import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { readHostBridge, type DesktopUpdateState } from './hostBridge';
import { useSkippedVersion } from './useSkippedVersion';

function useDesktopUpdateController(enabled: boolean) {
  const bridge = enabled ? readHostBridge() : null;
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  const [requestError, setRequestError] = useState(false);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!bridge?.getUpdate || !bridge.onUpdate) return;
    let active = true;
    let eventReceived = false;
    const off = bridge.onUpdate((next) => {
      eventReceived = true;
      if (active) setState(next);
    });
    void bridge
      .getUpdate()
      .then((next) => {
        if (active && !eventReceived) setState(next);
      })
      .catch(() => {
        if (active) setRequestError(true);
      });
    return () => {
      active = false;
      off();
    };
  }, [bridge]);
  const act = useCallback(
    async (action: 'check' | 'download' | 'install') => {
      if (pending) return;
      const method =
        action === 'check'
          ? bridge?.checkUpdate
          : action === 'download'
            ? bridge?.downloadUpdate
            : bridge?.installUpdate;
      if (!method) return;
      setPending(true);
      setRequestError(false);
      try {
        setState(await method());
      } catch {
        setRequestError(true);
      } finally {
        setPending(false);
      }
    },
    [bridge, pending]
  );
  const canSkip = state?.phase === 'available' && state.percent !== 100 && !!state.version;
  const [skipped, setSkipped] = useSkippedVersion('desktop', canSkip ? state.version : null);
  const available = !skipped && (state?.phase === 'available' || state?.phase === 'downloaded');
  return {
    state,
    act,
    pending,
    requestError,
    desktop: bridge !== null,
    canSkip,
    skipped,
    setSkipped,
    available
  };
}

export const DesktopUpdateContext = createContext<ReturnType<
  typeof useDesktopUpdateController
> | null>(null);

export function useDesktopUpdate() {
  const shared = useContext(DesktopUpdateContext);
  const local = useDesktopUpdateController(!shared);
  return shared ?? local;
}
