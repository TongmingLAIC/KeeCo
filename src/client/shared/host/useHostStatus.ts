import { useEffect, useState } from 'react';
import { hostSummary, readHostBridge, type HostStatusSnapshot } from './hostBridge';

function useHostSnapshot(enabled: boolean) {
  const [status, setStatus] = useState<HostStatusSnapshot | null>();
  useEffect(() => {
    if (!enabled) {
      setStatus(undefined);
      return;
    }
    const bridge = readHostBridge();
    if (!bridge) {
      setStatus(null);
      return;
    }
    let active = true;
    let receivedUpdate = false;
    const unsubscribe = bridge.onStatus((value) => {
      receivedUpdate = true;
      if (active) setStatus(value);
    });
    void bridge
      .getStatus()
      .then((value) => {
        if (active && !receivedUpdate) setStatus(value);
      })
      .catch(() => {
        if (active && !receivedUpdate) setStatus(null);
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [enabled]);
  return status;
}

export function useSystemAudioAvailable(enabled: boolean) {
  const status = useHostSnapshot(enabled);
  if (status === undefined) return;
  return (
    status?.capabilities.systemAudioCapture === true &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  );
}

export function useHostStatus() {
  const status = useHostSnapshot(true);
  return status ? hostSummary(status) : null;
}
