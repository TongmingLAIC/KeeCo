import { useEffect, useState } from 'react';
import { hostSummary, readHostBridge, type HostStatusSnapshot } from './hostBridge';

export function useHostStatus() {
  const [status, setStatus] = useState<HostStatusSnapshot | null>(null);
  useEffect(() => {
    const bridge = readHostBridge();
    if (!bridge) return;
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
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return status ? hostSummary(status) : null;
}
