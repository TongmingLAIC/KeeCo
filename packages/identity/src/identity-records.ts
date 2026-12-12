import type { AccountAuthentication } from './account-authentication.js';

/** Identity domain records. Dates are UTC ISO strings on the wire boundary. */

export type UserStatus = 'active' | 'suspended' | 'archived';

export interface UserRecord {
  id: string;
  tenantId: string;
  /** Normalized (trimmed, lowercased) — unique per tenant. */
  email: string;
  displayName: string;
  status: UserStatus;
  roles: string[];
  passwordHash: string;
  passwordChangeRequired: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  id: string;
  deviceId?: string;
  userId: string;
  tenantId: string;
  /** SHA-256 hex of the bearer token; the raw token never persists. */
  tokenHash: string;
  rememberMe: boolean;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  ip: string | null;
  userAgent: string | null;
}

export interface CreateUserInput {
  id: string;
  tenantId: string;
  email: string;
  displayName: string;
  roles: string[];
  passwordHash: string;
  passwordChangeRequired?: boolean;
}

export interface CreateSessionInput {
  deviceKey?: string | undefined;
  id: string;
  userId: string;
  tenantId: string;
  tokenHash: string;
  rememberMe: boolean;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
}

/**
 * D8 self-service registration (target design): one atomic unit = a new
 * personal tenant (kind='personal') + its single user holding tenant_admin.
 * The email must be unique across ALL personal tenants (the consumer-facing
 * identity space); the per-tenant (tenant_id, email) topology is
 * unchanged and the same email may still exist in organization tenants.
 */
export interface CreatePersonalAccountInput {
  /** Fresh tenant id for the personal space (caller-generated). */
  tenantId: string;
  tenantName: string;
  userId: string;
  email: string;
  displayName: string;
  passwordHash: string;
  /** Verified source credential, compared again inside the provisioning transaction. */
  participation?: { sourceUserId: string; verifiedPasswordHash: string };
  accountAuthentication?: AccountAuthentication;
}

export class PersonalSpaceProvisionError extends Error {
  constructor(
    readonly code:
      'personal_space_exists' | 'source_identity_changed' | 'personal_provision_unavailable'
  ) {
    super(code);
    this.name = 'PersonalSpaceProvisionError';
  }
}

export class DuplicateEmailError extends Error {
  constructor() {
    super('A user with this email already exists in the tenant');
    this.name = 'DuplicateEmailError';
  }
}

/**
 * D7 account deletion is defined only for personal spaces (the consumer
 * deletion right). Purging an organization tenant through this path is a
 * category error — the concept does not exist there (404 semantics, same
 * rule as the kind-gated governance surfaces).
 */
export class NotPersonalSpaceError extends Error {
  constructor(readonly tenantId: string) {
    super(`Tenant ${tenantId} is not a personal space`);
    this.name = 'NotPersonalSpaceError';
  }
}
export class AccountClosurePendingError extends Error {
  constructor() {
    super('Account closure requires settlement of other memberships and ownership');
    this.name = 'AccountClosurePendingError';
  }
}

/** D7 purge unit: one personal tenant and its single owning user. */
export interface PurgePersonalSpaceInput {
  tenantId: string;
  userId: string;
  purgedAt: string;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface IdentityStore {
  createUser(input: CreateUserInput): Promise<UserRecord>;
  /**
   * Atomic D8 registration: personal tenant anchor (kind='personal') + user +
   * tenant_admin binding + projection rewrite, all in one transaction. Throws
   * DuplicateEmailError when the email already owns a personal account.
   */
  createPersonalAccount(input: CreatePersonalAccountInput): Promise<UserRecord>;
  findUserByEmail(tenantId: string, email: string): Promise<UserRecord | null>;
  /**
   * Resolve an email in the personal-tenant space (login fallback for
   * self-service accounts, which live outside the configured tenant scope).
   */
  findPersonalUserByEmail(email: string): Promise<UserRecord | null>;
  getUser(id: string): Promise<UserRecord | null>;
  /** Account/participation liveness, independent of the user's role projection. */
  isAccountSubjectActive(id: string): Promise<boolean>;
  /** Legacy personal login is retired after account credential activation. */
  updatePassword(userId: string, passwordHash: string, updatedAt: string): Promise<void>;
  clearPasswordChangeRequired(userId: string, updatedAt: string): Promise<void>;
  setUserStatus(userId: string, status: UserStatus, updatedAt: string): Promise<void>;
  listUsers(tenantId: string): Promise<UserRecord[]>;
  revokeSession(id: string, revokedAt: string): Promise<void>;
  /** Revoke every live session of the user except `exceptSessionId`. */
  revokeOtherSessions(userId: string, exceptSessionId: string, revokedAt: string): Promise<void>;
  /**
   * D7 consumer deletion right: erase one whole personal space — the user row,
   * every session, external-identity bindings, role bindings/directory rows,
   * quota/code rows and the tenant anchor — as one atomic unit. A tombstone
   * audit entry at the platform anchor ('') records the purge BEFORE the
   * tenant-scoped audit rows go; the personal tenant's own audit log is part
   * of what is deleted. Throws NotPersonalSpaceError when the tenant is not
   * kind='personal' (organization tenants are never purged through this path).
   *
   * Scope boundary (slice E, honest coverage): identity-domain tables only.
   * Business-domain tables carrying tenant_id (agents, memories, usage, …)
   * have no FK to identity_tenants and are NOT cascaded here — their purge is
   * follow-up work; nothing there references the deleted rows by FK, so the
   * identity purge cannot leave the database in a violated state.
   */
  purgePersonalSpace(
    input: PurgePersonalSpaceInput
  ): Promise<void | import('./personal-space-purge.js').PersonalSpaceDeletion>;
}
