import { useKeeBinding } from '@keeco/plugins/kee/client/KeePanel';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';

export interface KeeHomeSession {
  /** The resident agent's one protected conversation. */
  homeSessionId?: string;
  /** Binding lifecycle: 'active' | 'paused'. */
  residentStatus?: string;
}

/**
 * The resident KeeBot agent's home session: the one protected conversation
 * that carries every KeeBot exchange. Consumers route to it (dedicated window,
 * sidebar filtering, @-handoff) instead of ever creating a second one.
 */
export function useKeeHomeSession(enabled = true): KeeHomeSession {
  const { user, status } = useAuth();
  const scope = [user?.tenantId, authSubjectId(user)];
  const binding = useKeeBinding(scope, ['kee', ...scope], enabled && status === 'authenticated');
  return {
    homeSessionId: binding.data?.homeSessionId,
    residentStatus: binding.data?.status
  };
}
