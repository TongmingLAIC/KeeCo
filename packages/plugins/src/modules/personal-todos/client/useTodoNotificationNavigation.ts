import { useNavigate } from 'react-router-dom';
import { apiCommand } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { isRetryablePollError, useIdlePoll } from '@keeco/shared/hooks/useIdlePoll';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

function isRetryableReminderPollError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  // Startup/resume admission on native hosts may temporarily reject before ready.
  if (status === 401 || status === 403) return true;
  return isRetryablePollError(error);
}

/** The native host consumes only a locally issued notification and rechecks the original todo owner. */
export function useTodoNotificationNavigation() {
  const navigate = useNavigate();
  const { status, user } = useAuth();
  const authKey = user?.id ?? user?.accountId ?? user?.ownerId ?? '';
  useIdlePoll({
    enabled: hostCapability('deviceActions') && status === 'authenticated',
    resetKey: `${status}:${authKey}`,
    intervalMs: 5000,
    idleIntervalsMs: [5000, 15000, 30000],
    maxErrorIntervalMs: 30000,
    shouldRetryError: isRetryableReminderPollError,
    wakeOnFocus: true,
    poll: async ({ signal }) => {
      const result = await apiCommand<{ route: string | null }>(
        '/api/v1/personal-todos/reminders/open',
        {}
      );
      if (signal.aborted) return 'stop';
      if (result.route && /^\/\?homeView=todos&todoId=[0-9a-f-]{36}$/.test(result.route)) {
        void navigate(result.route);
        return 'active';
      }
      return 'idle';
    }
  });
}
