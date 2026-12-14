import { useNavigate } from 'react-router-dom';
import { apiCommand } from '@keeco/shared/api';
import { isRetryablePollError, useIdlePoll } from '@keeco/shared/hooks/useIdlePoll';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

/** The native host consumes only a locally issued notification and rechecks the original todo owner. */
export function useTodoNotificationNavigation() {
  const navigate = useNavigate();
  useIdlePoll({
    enabled: hostCapability('deviceActions'),
    intervalMs: 5000,
    idleIntervalsMs: [5000, 15000, 30000],
    maxErrorIntervalMs: 30000,
    shouldRetryError: isRetryablePollError,
    wakeOnFocus: true,
    poll: async () => {
      const result = await apiCommand<{ route: string | null }>(
        '/api/v1/personal-todos/reminders/open',
        {}
      );
      if (result.route && /^\/\?homeView=todos&todoId=[0-9a-f-]{36}$/.test(result.route)) {
        void navigate(result.route);
        return 'active';
      }
      return 'idle';
    }
  });
}
