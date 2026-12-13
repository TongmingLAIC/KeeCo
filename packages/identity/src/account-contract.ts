import type { AccountAuthentication } from './account-authentication.js';

/**
 * Neutral account contract (mobile shared-portability slice, 2026-10-22).
 *
 * Everything in this module is runtime-free of Node and PostgreSQL: the error
 * vocabulary and the login/principal shapes the SQLite account authority
 * answers with. `account-identity.ts` re-exports these SAME declarations, so
 * the Node barrel, `instanceof` checks and every existing consumer keep their
 * class identity; the portable subpath (`@keeco/identity/portable`) exposes
 * them without dragging the PG service in. The declaration site lives here
 * because the SQLite account store needs them and must stay closable over a
 * non-Node runtime.
 */

export class AccountIdentityError extends Error {
  readonly statusCode: number;
  constructor(
    readonly code:
      | 'account_unavailable'
      | 'invalid_credentials'
      | 'login_locked'
      | 'email_already_registered'
      | 'invalid_password'
      | 'verified_email_required'
      | 'external_identity_org_mismatch'
      | 'bound_user_inactive'
      | 'external_identity_unbound'
      | 'external_identity_already_bound'
      | 'local_account_binding_forbidden'
      | 'fresh_authentication_required'
      | 'password_already_set'
      | 'account_backend_unavailable'
  ) {
    super(code);
    this.name = 'AccountIdentityError';
    this.statusCode =
      code === 'login_locked'
        ? 429
        : code === 'email_already_registered'
          ? 409
          : code === 'invalid_password'
            ? 400
            : code === 'account_backend_unavailable'
              ? 503
              : 401;
  }
}
export interface AccountPrincipal {
  authentication: AccountAuthentication;
  email: string;
  displayName: string;
  session: {
    id: string;
    deviceId?: string;
    createdAt: string;
    expiresAt: string;
    rememberMe: boolean;
    ip: string | null;
    userAgent: string | null;
  };
}
export interface AccountLogin {
  token: string;
  principal: AccountPrincipal;
}

/**
 * The account's OWNER USER row, read from the same identity tables the
 * bootstrap wrote (`identity_accounts.owner_user_id` → `identity_users`).
 * Mobile trusted hosts use this to derive the shared UI's `/me` view from
 * the real identity record — same authority, read-only, no second store.
 */
export interface AccountOwnerUserView {
  accountId: string;
  userId: string;
  tenantId: string;
  email: string;
  displayName: string;
  status: string;
  roles: string[];
}
