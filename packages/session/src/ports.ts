/**
 * Persistence port for the unified Session domain (contract §3). The store
 * owns transactional seq allocation (inputs, events), the alias registry and
 * run binding. Execution facts stay in the run ledger; admission decisions
 * stay in the service — this port is the durable substrate both rely
 * on. Lock ordering: submission → session row → run row → interaction row.
 */

import type {
  PrincipalType,
  RunBindingInput,
  SessionAliasRecord,
  SessionAliasSourceKind,
  CurrentSessionAliasSourceKind,
  SessionLifecycle,
  SessionMemberRole,
  SessionMembershipRecord,
  SessionRecord
} from './domain.js';

/** Tenant-only scope: enough for every single-session operation. */
export interface SessionTenantScope {
  tenantId: string;
}

/** Full scope: adds the workspace partition used by list queries. */
export interface SessionScope extends SessionTenantScope {
  workspaceId: string;
}

export interface CreateSessionInput {
  /** Trusted domain import; independent identity and immutable source context only. */
  importOrigin?: import('@keeco/contracts').SessionImportOrigin;
  /** Trusted management invocation; deduplicates creation and binds project atomically. */
  management?: {
    commandKey: string;
    projectId?: string;
    agentDraftTarget?: SessionRecord['agentDraftTarget'];
    /** An original-app observation enters the catalog only after a KeeCo input. */
    externalHistory?: boolean;
  };
  sessionId: string;
  tenantId: string;
  workspaceId: string;
  ownerType: PrincipalType;
  ownerId: string;
  title: string;
  titleSource?: 'manual';
  /** Current transport aliases; migration-source aliases are read-only. */
  aliases?: readonly { sourceKind: CurrentSessionAliasSourceKind; sourceId: string }[];
  now: Date;
}

export interface EnsureSessionByAliasInput {
  projectId?: string;
  tenantId: string;
  workspaceId: string;
  sourceKind: CurrentSessionAliasSourceKind;
  sourceId: string;
  ownerType: PrincipalType;
  ownerId: string;
  title: string;
  now: Date;
}

export type RenameOutcome =
  | { outcome: 'renamed'; session: SessionRecord }
  | { outcome: 'revision_conflict'; session: SessionRecord };

export type LifecycleOutcome =
  | { outcome: 'updated'; session: SessionRecord }
  | { outcome: 'revision_conflict'; session: SessionRecord };

export type StopEpochOutcome =
  | { outcome: 'bumped'; session: SessionRecord }
  | { outcome: 'stop_epoch_conflict'; session: SessionRecord };

export type AddMemberOutcome =
  | { outcome: 'added'; membership: SessionMembershipRecord }
  | { outcome: 'duplicate'; membership: SessionMembershipRecord };

export interface MembershipChangeAudit {
  actor: { type: PrincipalType; id: string };
  reason?: string;
  self?: boolean;
}

export type BindRunOutcome =
  { outcome: 'bound'; runId: string } | { outcome: 'live_root_exists'; runId: string };

export interface AppendEventInput {
  eventId: string;
  type: string;
  source: { kind: string; id: string; eventId: string };
  actor: { type: PrincipalType; id: string };
  cause?: unknown;
  itemId?: string | null;
  itemRevision?: number | null;
  audience?: 'members' | 'editors' | 'owner';
  payload: unknown;
  occurredAt: Date;
}

export interface AppendedEvent extends AppendEventInput {
  sessionId: string;
  seq: number;
}

export interface SessionEventRow extends AppendedEvent {
  schemaVersion: number;
}

/**
 * Durable store for unified sessions. All mutating operations are
 * transactional and take the session row lock before allocating sequences,
 * so seq is gap-free per session under the contract §5 lock order.
 */
export interface SessionStore {
  /** Resolve the preallocated identity only; consumption is still transactional. */
  getDraftId(scope: SessionTenantScope, actorId: string, token: string): Promise<string | null>;
  /** Fork identity, membership and both lineage facts commit together. */
  createFork(
    input: CreateSessionInput & {
      origin: NonNullable<SessionRecord['forkOrigin']>;
      expectedPolicyRevision: number;
      creationToken?: string;
    }
  ): Promise<{ session: SessionRecord; replayed: boolean }>;
  createSession(input: CreateSessionInput): Promise<SessionRecord>;

  /**
   * Atomic find-or-create by alias (US11 channel entry): concurrent callers
   * for one alias key converge on exactly ONE session — never two rows where
   * one alias insert won and the other session orphaned. The owner is
   * explicit (the channel-mapped principal), unlike admission's self-minted
   * owner; one alias row maps to exactly one session for its whole life.
   */
  ensureSessionByAlias(
    input: EnsureSessionByAliasInput
  ): Promise<{ session: SessionRecord; created: boolean }>;

  getSession(scope: SessionTenantScope, sessionId: string): Promise<SessionRecord | null>;
  getSessionAudience?(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<
    | (Pick<SessionRecord, 'lifecycle' | 'ownerType' | 'ownerId'> & {
        activeMembers: Pick<SessionMembershipRecord, 'principalType' | 'principalId'>[];
      })
    | null
  >;

  /**
   * Branches (forks) whose origin is this session, newest first — the
   * adoption surface reads lineage, never branch content (G3 分支采纳).
   */
  listForks(
    scope: SessionTenantScope,
    sessionId: string,
    options?: { limit?: number }
  ): Promise<
    Array<{
      sessionId: string;
      title: string;
      lifecycle: string;
      throughSeq: number;
      updatedAt: Date;
    }>
  >;

  /** Resolve a legacy root (assistant/collaboration id) to its session. */
  resolveAlias(
    tenantId: string,
    sourceKind: SessionAliasSourceKind,
    sourceId: string
  ): Promise<SessionAliasRecord | null>;

  listSessions(
    scope: SessionScope,
    principalId: string,
    options?: {
      historyOnly?: boolean;
      runningOnly?: boolean;
      attentionOnly?: boolean;
      sessionIds?: readonly string[];
      limit?: number;
      cursor?: string;
      subjects?: readonly { tenantId: string; userId: string }[];
    }
  ): Promise<{ sessions: SessionRecord[]; nextCursor: string | null }>;

  /**
   * T8 调试历史: the caller's session-debug conversations for one agent,
   * newest-updated first. Ordinary listSessions EXCLUDES debug sessions by
   * contract; this is the only listing surface that surfaces them, and only
   * to the owner recorded at admission (the sealing principal's subject id).
   */
  listDebugSessions(
    scope: SessionScope,
    input: { agentId: string; ownerId: string; limit?: number }
  ): Promise<SessionRecord[]>;

  renameSession(
    scope: SessionTenantScope,
    sessionId: string,
    title: string,
    expectedRevision: number,
    now: Date,
    source?: 'manual' | 'requested' | 'auto' | 'delegated'
  ): Promise<RenameOutcome>;

  setLifecycle(
    scope: SessionTenantScope,
    sessionId: string,
    lifecycle: SessionLifecycle,
    expectedRevision: number,
    now: Date
  ): Promise<LifecycleOutcome>;

  /** T3 control: advance the fence and atomically freeze/re-arm dispatch. */
  bumpStopEpoch(
    scope: SessionTenantScope,
    sessionId: string,
    expectedStopEpoch: number,
    now: Date,
    dispatchPaused?: boolean
  ): Promise<StopEpochOutcome>;

  // ---- Membership ------------------------------------------------------------------

  addMembership(input: {
    sessionId: string;
    tenantId: string;
    principalType: PrincipalType;
    principalId: string;
    role: SessionMemberRole;
    historyGrant: boolean;
    historyFromInputSeq?: number | null;
    audit?: MembershipChangeAudit;
    now: Date;
  }): Promise<AddMemberOutcome>;

  removeMembership(
    scope: SessionTenantScope,
    sessionId: string,
    principalType: PrincipalType,
    principalId: string,
    now: Date,
    audit?: MembershipChangeAudit
  ): Promise<{ outcome: 'removed' | 'member_not_found' | 'last_owner' }>;

  listMemberships(scope: SessionTenantScope, sessionId: string): Promise<SessionMembershipRecord[]>;

  // ---- Run binding -------------------------------------------------------------------

  /**
   * Bind a run row to the session (agent_runs.session_id/run_role/...).
   * The one-live-root invariant is enforced constructively by the partial
   * unique index; a competing live root maps to `live_root_exists`.
   */
  bindRun(scope: SessionTenantScope, input: RunBindingInput, now: Date): Promise<BindRunOutcome>;

  /** Set/clear the session's main (most recent root) run pointer. */
  setMainRun(scope: SessionTenantScope, sessionId: string, runId: string | null): Promise<void>;

  // ---- Event stream -------------------------------------------------------------------

  /**
   * Append events transactionally: allocate consecutive seqs under the
   * session row lock. Idempotent per (source.kind, source.eventId) —
   * repeated projection delivery replays the stored row instead of appending.
   */
  appendEvents(
    scope: SessionTenantScope,
    sessionId: string,
    events: readonly AppendEventInput[]
  ): Promise<AppendedEvent[]>;

  listEvents(
    scope: SessionTenantScope,
    sessionId: string,
    options: { afterSeq?: number; limit?: number }
  ): Promise<{ events: SessionEventRow[]; lastSeq: number }>;

  /** Immutable events for the admitted item window, bounded by its read watermark. */
  listItemEvents(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[],
    throughSeq: number
  ): Promise<SessionEventRow[]>;

  /** Current event head (for cursor construction and gap detection). */
  eventHead(scope: SessionTenantScope, sessionId: string): Promise<number>;
}
