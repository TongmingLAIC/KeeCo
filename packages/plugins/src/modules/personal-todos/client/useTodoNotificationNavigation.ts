import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { readNativeBridgeCarrier } from '@keeco/contracts/mobile-native-bridge';
import { apiCommand } from '@keeco/shared/api';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
/** The native host consumes only a locally issued notification and rechecks the original todo owner. */
export function useTodoNotificationNavigation() {
  const navigate = useNavigate();
  useEffect(() => {
    if (!hostCapability('deviceActions')) return;
    const carrier = readNativeBridgeCarrier();
    if (!carrier) return;
    let stop: (() => void) | undefined;
    let active = true;
    let busy = false;
    let pending = false;
    let timer: number | undefined;
    let retryMs = 1000;
    const hidden = () => document.visibilityState === 'hidden';
    const open = async () => {
      window.clearTimeout(timer);
      if (!active || busy || hidden()) return;
      busy = true;
      let delay = stop ? 60_000 : 5000;
      try {
        const result = await apiCommand<{ route: string | null }>(
          '/api/v1/personal-todos/reminders/open',
          {}
        );
        retryMs = 1000;
        if (
          active &&
          result.route &&
          /^\/\?homeView=todos&todoId=[0-9a-f-]{36}$/.test(result.route)
        )
          void navigate(result.route);
      } catch {
        // Startup/resume can precede host admission.
        delay = Math.min(delay, retryMs);
        retryMs = Math.min(retryMs * 2, 60_000);
      } finally {
        busy = false;
        if (active && !hidden()) timer = window.setTimeout(open, pending ? 0 : delay);
        pending = false;
      }
    };
    if (carrier.changeHints === true && typeof carrier.onEvent === 'function') {
      try {
        const unsubscribe = carrier.onEvent((event) => {
          if (event?.kind !== 'todo.opened') return;
          if (busy) pending = true;
          else void open();
        });
        if (typeof unsubscribe === 'function') stop = unsubscribe;
      } catch {
        // Keep polling if the document's event channel is unavailable.
      }
    }
    void open();
    window.addEventListener('focus', open);
    document.addEventListener('visibilitychange', open);
    return () => {
      active = false;
      stop?.();
      window.clearTimeout(timer);
      window.removeEventListener('focus', open);
      document.removeEventListener('visibilitychange', open);
    };
  }, [navigate]);
}
