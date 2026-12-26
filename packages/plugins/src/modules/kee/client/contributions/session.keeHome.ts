import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import type { KeeHomeSession, SessionKeeHome } from '@keeco/shared/pluginUI/keePanel';
import { useKeeBinding } from '../KeePanel';

function useKeeHomeSession(enabled = true): KeeHomeSession {
  const { user, status } = useAuth();
  const scope = [user?.tenantId, authSubjectId(user)];
  const binding = useKeeBinding(scope, ['kee', ...scope], enabled && status === 'authenticated');
  return {
    homeSessionId: binding.data?.homeSessionId,
    residentStatus: binding.data?.status
  };
}

export default { value: { useKeeHomeSession } satisfies SessionKeeHome };
