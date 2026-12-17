import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { apiCommand } from '@keeco/shared/api';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
/** The native host consumes only a locally issued notification and rechecks the original todo owner. */
export function useTodoNotificationNavigation() {
  const navigate = useNavigate();
  useEffect(() => {
    if (!hostCapability('deviceActions')) return;
    let active = true,
      busy = false;
    const open = async () => {
      if (!active || busy || document.visibilityState === 'hidden') return;
      busy = true;
      try {
        const result = await apiCommand<{ route: string | null }>(
          '/api/v1/personal-todos/reminders/open',
          {}
        );
        if (
          active &&
          result.route &&
          /^\/\?homeView=todos&todoId=[0-9a-f-]{36}$/.test(result.route)
        )
          void navigate(result.route);
      } catch {
        /* Startup/resume admission may still be closed; retry after the host is ready. */
      } finally {
        busy = false;
      }
    };
    void open();
    const timer = setInterval(() => void open(), 5000);
    window.addEventListener('focus', open);
    document.addEventListener('visibilitychange', open);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('focus', open);
      document.removeEventListener('visibilitychange', open);
    };
  }, [navigate]);
}
