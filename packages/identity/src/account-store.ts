import type { AccountLogin, AccountPrincipal } from './account-contract.js';

/**
 * The account use cases a local entry needs to authenticate its default
 * actor. Password, Feishu and account-lifecycle use cases stay with
 * AccountIdentityService.
 */

export interface AccountUseCaseMetadata {
  ip: string | null;
  userAgent: string | null;
  deviceKey?: string | undefined;
}

export interface AccountIdentityStorePort {
  /**
   * The trusted local-mode bootstrap/login: creates the default account
   * — personal tenant, owner user, tenant_admin binding, unusable credential,
   * audit trail and a live session — as one atomic unit on first call, then
   * mints sessions for the SAME account forever after. A second default can
   * never come into existence.
   */
  localDefault(
    metadata: AccountUseCaseMetadata
  ): Promise<{ login: AccountLogin; tenantId: string }>;
  /** Account-session principal for a live `acs_` token, else null. */
  resolve(token: string): Promise<AccountPrincipal | null>;
  /** Revoke the session a token points at (撤销). Idempotent. */
  logout(token: string): Promise<void>;
}
