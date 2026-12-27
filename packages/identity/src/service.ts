import { PersonalSpaceBusyError, type PersonalSpaceDeletion } from './personal-space-purge.js';
import { newEntityId } from '@keeco/ids';
import { hashPassword, passwordPolicyError } from './password.js';
import {
  NotPersonalSpaceError,
  AccountClosurePendingError,
  type IdentityStore,
  type UserRecord
} from './store.js';

/** Stable public identity error identifiers (frontend errorCodes.ts). */
export const IDENTITY_ERRORS = {
  invalidCredentials: 'E100002',
  accountInactive: 'E100003',
  loginLocked: 'E100007',
  invalidLogin: 'E100010',
  activationInvalid: 'E100011',
  identityUnavailable: 'E100012'
} as const;

/** Self-service registration failure codes (new surface; not legacy E-codes). */
export const REGISTRATION_ERRORS = {
  invalidRegistration: 'invalid_registration',
  emailAlreadyRegistered: 'email_already_registered'
} as const;

/** Account-purge failure codes (D7 deletion right; new surface). */
export const ACCOUNT_ERRORS = {
  notFound: 'not_found',
  notPersonalSpace: 'not_personal_space',
  busy: 'personal_space_busy',
  closurePending: 'account_closure_pending'
} as const;

export type PurgeOwnAccountResult =
  | { ok: true; deletion?: PersonalSpaceDeletion }
  | { ok: false; code: (typeof ACCOUNT_ERRORS)[keyof typeof ACCOUNT_ERRORS]; message: string };

export interface IdentityServiceOptions {
  store: IdentityStore;
  /** Directory scope for explicit operator user provisioning. */
  tenantId: string;
  now?: () => Date;
  makeId?: (prefix: string) => string;
}

export class IdentityService {
  private readonly store: IdentityStore;
  private readonly tenantId: string;
  private readonly now: () => Date;
  private readonly makeId: (prefix: string) => string;

  constructor(options: IdentityServiceOptions) {
    this.store = options.store;
    this.tenantId = options.tenantId;
    this.now = options.now ?? (() => new Date());
    this.makeId = options.makeId ?? (() => newEntityId());
  }

  /** Create a user (CLI bootstrap / admin flows). Throws DuplicateEmailError. */
  async createUser(input: {
    email: string;
    displayName: string;
    password: string;
    roles?: string[];
    passwordChangeRequired?: boolean;
  }): Promise<UserRecord> {
    const policyError = passwordPolicyError(input.password);
    if (policyError) throw new Error(policyError);
    return this.store.createUser({
      id: this.makeId('usr'),
      tenantId: this.tenantId,
      email: input.email,
      displayName: input.displayName,
      roles: input.roles ?? ['member'],
      passwordHash: await hashPassword(input.password),
      ...(input.passwordChangeRequired !== undefined
        ? { passwordChangeRequired: input.passwordChangeRequired }
        : {})
    });
  }

  async listUsers(): Promise<UserRecord[]> {
    return this.store.listUsers(this.tenantId);
  }

  /**
   * Read one user by id (E01 execution binding): the dispatch-time account
   * liveness check needs the CURRENT status of a previously authenticated
   * subject. Read-only delegation — no enumeration, no credential material.
   */
  async userById(userId: string): Promise<UserRecord | null> {
    if (!(await this.store.isAccountSubjectActive(userId))) return null;
    return this.store.getUser(userId);
  }

  /**
   * D7 consumer deletion right: the authenticated owner erases their whole
   * personal space — user, sessions (including the calling one), bindings and
   * the tenant anchor — as one atomic store transaction. Defined ONLY for
   * kind='personal': organization tenants answer not_personal_space (the
   * concept does not exist there; tenant deletion is an operations matter,
   * not self-service). The kind proof is re-done inside the store transaction
   * so a kind change between read and write cannot slip a purge through.
   */
  async purgeOwnAccount(userId: string): Promise<PurgeOwnAccountResult> {
    const user = await this.store.getUser(userId);
    if (!user) {
      return { ok: false, code: ACCOUNT_ERRORS.notFound, message: 'User not found' };
    }
    try {
      const deletion = await this.store.purgePersonalSpace({
        tenantId: user.tenantId,
        userId: user.id,
        purgedAt: this.now().toISOString()
      });
      return deletion?.status === 'pending_bytes' ? { ok: true, deletion } : { ok: true };
    } catch (error) {
      if (error instanceof AccountClosurePendingError)
        return { ok: false, code: ACCOUNT_ERRORS.closurePending, message: error.message };
      if (error instanceof PersonalSpaceBusyError)
        return { ok: false, code: ACCOUNT_ERRORS.busy, message: error.message };
      if (error instanceof NotPersonalSpaceError) {
        return {
          ok: false,
          code: ACCOUNT_ERRORS.notPersonalSpace,
          message: '仅个人空间支持账号删除。'
        };
      }
      throw error;
    }
  }
}
