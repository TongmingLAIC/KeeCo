import type { AuthUser } from '@keeco/shared/auth/AuthContext';
import { authSubjectId } from '@keeco/shared/auth/subject';

export function fileNavigationOwner(user: AuthUser | null | undefined) {
  return user ? JSON.stringify([authSubjectId(user), user.tenantId, user.id]) : undefined;
}
