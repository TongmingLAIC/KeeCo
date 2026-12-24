import type { SessionActorRef } from './admission.js';
import { effectiveRole, roleAllows, SessionError, type SessionMemberRole } from './domain.js';
import type { PrincipalType } from './domain.js';
import type { SessionStore, SessionTenantScope } from './ports.js';

/**
 * US08 membership surface (contract §6): invite/revoke/leave on top of the
 * session store. The store already owns the durable rules — policy_revision
 * bumps on every membership change (which is what invalidates old cursors and
 * narrows live streams), the last-owner guard, and dedup by principal — so
 * this service adds ONLY the gate chain and the facts:
 *
 * - invites default to the SMALLEST explicit scope: no history grant and the
 *   join boundary at the current input head. Past private conversations are
 *   not shared until the inviter explicitly widens the grant (B02 — 私密信息
 *   不靠模型自律保护, and definitely not by default).
 * - human memberships and Agent memberships are rows; a DELEGATION is not a
 *   membership: SessionDelegation child runs never appear here, and
 *   service principals are not invitable at all — they are runtime identities.
 * - every membership change appends a durable fact, so the policy story is
 *   reconstructable from the log even though the rows are authoritative.
 */

/** Collaboration participation roles → session member roles (US08 bridge). */
export type CollaborationParticipantRole =
  'owner' | 'coordinator' | 'contributor' | 'reviewer' | 'observer';

const COLLABORATION_ROLE_MAP: Record<CollaborationParticipantRole, SessionMemberRole> = {
  owner: 'owner',
  coordinator: 'editor',
  contributor: 'editor',
  reviewer: 'reviewer',
  observer: 'viewer'
};

export function participantRoleToSessionRole(
  role: CollaborationParticipantRole
): SessionMemberRole {
  return COLLABORATION_ROLE_MAP[role];
}

export interface SessionParticipantsOptions {
  store: SessionStore;
  now?: () => Date;
}

export type InviteResult =
  | {
      outcome: 'invited' | 'duplicate';
      membership: import('./domain.js').SessionMembershipRecord;
      policyRevision: number;
    }
  | {
      outcome: 'refused';
      code: 'session_not_found' | 'session_not_writable' | 'permission_denied' | 'invalid_request';
      message: string;
    };

export type RevokeResult =
  | { outcome: 'removed'; policyRevision: number }
  | { outcome: 'last_owner'; message: string }
  | { outcome: 'member_not_found' }
  | {
      outcome: 'refused';
      code: 'session_not_found' | 'permission_denied';
      message: string;
    };

export class SessionParticipants {
  private readonly store: SessionStore;
  private readonly now: () => Date;

  constructor(options: SessionParticipantsOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Invite a principal. `historyGrant`/`historyFromInputSeq` are BOTH optional
   * and the default is the narrowest reading position: no grant, boundary at
   * the current input head (everything before the join is invisible). Widening
   * is an explicit act by the inviter, recorded in the row and the fact.
   */
  async invite(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: {
      principalType: 'human' | 'agent';
      principalId: string;
      role: SessionMemberRole;
      /** Full-history grant; explicit widening (default false). */
      historyGrant?: boolean;
      /** First visible input seq when not fully granted; default = join boundary. */
      historyFromInputSeq?: number;
      reason?: string;
    }
  ): Promise<InviteResult> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    if (session.lifecycle !== 'open') {
      return { outcome: 'refused', code: 'session_not_writable', message: '会话不可写入。' };
    }
    const memberships = await this.store.listMemberships(scope, sessionId);
    const actorRole = effectiveRole(memberships, actor.type, actor.id);
    if (!actorRole || !roleAllows(actorRole, 'member.manage')) {
      return { outcome: 'refused', code: 'permission_denied', message: '无成员管理权限。' };
    }
    if (input.role === 'owner') {
      // Ownership transfer is a control-surface change with its own rules;
      // an invite never mints a second owner implicitly.
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '邀请不能直接授予 owner；所有权移交走专门的控制路径。'
      };
    }
    const historyGrant = input.historyGrant ?? false;
    const boundary =
      historyGrant || input.historyFromInputSeq !== undefined
        ? (input.historyFromInputSeq ?? 0)
        : session.nextInputSeq;
    try {
      const added = await this.store.addMembership({
        sessionId,
        tenantId: scope.tenantId,
        principalType: input.principalType,
        principalId: input.principalId,
        role: input.role,
        historyGrant,
        historyFromInputSeq: historyGrant ? null : boundary,
        audit: {
          actor: { type: actor.type, id: actor.id },
          ...(input.reason === undefined ? {} : { reason: input.reason })
        },
        now: this.now()
      });
      const after = await this.store.getSession(scope, sessionId);
      const policyRevision = after?.policyRevision ?? session.policyRevision;
      if (added.outcome === 'duplicate') {
        return { outcome: 'duplicate', membership: added.membership, policyRevision };
      }
      return { outcome: 'invited', membership: added.membership, policyRevision };
    } catch (error) {
      if (
        error instanceof SessionError &&
        (error.code === 'permission_denied' ||
          error.code === 'session_not_found' ||
          error.code === 'session_not_writable')
      )
        return { outcome: 'refused', code: error.code, message: error.message };
      throw error;
    }
  }

  /** Revoke a membership. The store refuses to remove the last active owner. */
  async revoke(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    target: { principalType: PrincipalType; principalId: string }
  ): Promise<RevokeResult> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    const memberships = await this.store.listMemberships(scope, sessionId);
    const actorRole = effectiveRole(memberships, actor.type, actor.id);
    if (!actorRole || !roleAllows(actorRole, 'member.manage')) {
      return { outcome: 'refused', code: 'permission_denied', message: '无成员管理权限。' };
    }
    try {
      const removed = await this.store.removeMembership(
        scope,
        sessionId,
        target.principalType,
        target.principalId,
        this.now(),
        { actor: { type: actor.type, id: actor.id } }
      );
      if (removed.outcome === 'last_owner') {
        return { outcome: 'last_owner', message: '不能移除最后一个所有者。' };
      }
      if (removed.outcome === 'member_not_found') return { outcome: 'member_not_found' };
      const after = await this.store.getSession(scope, sessionId);
      return {
        outcome: 'removed',
        policyRevision: after?.policyRevision ?? session.policyRevision
      };
    } catch (error) {
      if (
        error instanceof SessionError &&
        (error.code === 'permission_denied' || error.code === 'session_not_found')
      )
        return { outcome: 'refused', code: error.code, message: error.message };
      throw error;
    }
  }

  /** A member removes themselves; no member.manage privilege required. */
  async leave(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string
  ): Promise<RevokeResult> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    try {
      const removed = await this.store.removeMembership(
        scope,
        sessionId,
        actor.type,
        actor.id,
        this.now(),
        { actor: { type: actor.type, id: actor.id }, self: true }
      );
      if (removed.outcome === 'last_owner') {
        return { outcome: 'last_owner', message: '所有者需先移交所有权才能离开。' };
      }
      if (removed.outcome === 'member_not_found') return { outcome: 'member_not_found' };
      const after = await this.store.getSession(scope, sessionId);
      return {
        outcome: 'removed',
        policyRevision: after?.policyRevision ?? session.policyRevision
      };
    } catch (error) {
      if (
        error instanceof SessionError &&
        (error.code === 'permission_denied' || error.code === 'session_not_found')
      )
        return { outcome: 'refused', code: error.code, message: error.message };
      throw error;
    }
  }

  /** Membership list for anyone who can read the session. */
  async list(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string
  ): Promise<import('./domain.js').SessionMembershipRecord[] | null> {
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'session.read')) return null;
    return memberships;
  }
}
