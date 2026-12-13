import { useEffect, useState } from 'react';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { retryServiceNow, useServiceUnavailable } from '../../shared/api/serviceAvailability';
import { readHostBridge, type HostBackendPhase } from '../../shared/host/hostBridge';
import { hasMobileNativeCarrier } from '../../shared/api/mobileNativeTransport';
import { Button } from './Controls';
import { StatusNotice } from './StatusNotice';
import './ServiceStatusNotice.css';

function useHostBackendPhase(active: boolean): HostBackendPhase | null {
  const [phase, setPhase] = useState<HostBackendPhase | null>(null);
  useEffect(() => {
    const bridge = active ? readHostBridge() : null;
    if (!bridge) return;
    let mounted = true;
    const accept = (next: HostBackendPhase) => {
      if (!mounted) return;
      setPhase(next);
      if (next === 'ready') retryServiceNow();
    };
    const unsubscribe = bridge.onStatus((status) => accept(status.backend.phase));
    void bridge
      .getStatus()
      .then((status) => accept(status.backend.phase))
      .catch(() => {});
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [active]);
  return active ? phase : null;
}

function useBrowserOffline(active: boolean): boolean {
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (!active) return;
    const update = () => setOffline(navigator.onLine === false);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, [active]);
  return active && offline;
}

/** The single place an outage is stated; the surfaces it interrupted wait for it to end. */
export function ServiceStatusNotice() {
  useInterfaceLanguage();
  const unavailable = useServiceUnavailable();
  const phase = useHostBackendPhase(unavailable);
  const offline = useBrowserOffline(unavailable);
  if (!unavailable) return null;
  const stopped = phase === 'failed' || phase === 'stopped';
  const text = stopped
    ? copy('本机服务未在运行，请重新打开应用。')
    : phase === 'starting' || phase === 'restarting'
      ? copy('本机服务正在重启，恢复后会自动继续。')
      : hasMobileNativeCarrier()
        ? copy('手机运行服务暂不可用，恢复后会自动继续。')
        : offline
          ? copy('网络已断开，恢复后会自动重新连接。')
          : copy('无法连接服务，正在重新连接。');
  return (
    <StatusNotice
      className="service-status-notice"
      tone={stopped ? 'error' : 'warning'}
      role="status"
      aria-live="polite"
      actions={<Button onClick={retryServiceNow}>{copy('立即重试')}</Button>}
    >
      {text}
    </StatusNotice>
  );
}
