import type { AuthUser } from './AuthContext';

/** False until the host has resolved its principal. */
export function isLocalOwner(
  user: AuthUser | null | undefined
): user is AuthUser & { kind: 'local-owner' } {
  return user?.kind === 'local-owner';
}

/** Cache and UI lifecycle scope only; never a credential or a cloud account ID. */
export function authSubjectId(user: AuthUser | null | undefined): string | undefined {
  return isLocalOwner(user) ? user.ownerId : user?.accountId;
}

/** The id space `authSubjectId` belongs to. */
export function authSubjectKind(user: AuthUser | null | undefined): 'local-owner' | 'account' {
  return isLocalOwner(user) ? 'local-owner' : 'account';
}
