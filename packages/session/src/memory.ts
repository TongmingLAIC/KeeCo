import { visibleSessionTitle } from './title.js';
import { prepareConversationEvent } from './conversation-events.js';
import {
  ProcessAppendGuard,
  prepareProcessEvent,
  assertProcessReplay
} from './process-event-integrity.js';
import { needsAttention, attentionEvent } from './attention.js';
import { itemInRecovery } from './recovery/model.js';
import { membershipEvent } from './membership-events.js';
import { sessionItemEvidence, type SessionItemEvidence } from './item-evidence.js';
import type { MembershipChangeAudit } from './ports.js';
import { newEntityId } from '@keeco/ids';
import { assertCurrentAliasKind } from './historical-context.js';
import {
  currentCapabilityId,
  sessionImportOriginSchema,
  type SessionItemView
} from '@keeco/contracts';
import { SessionError, sameForkOrigin, effectiveRole, roleAllows } from './domain.js';
import type {
  PrincipalType,
  RunBindingInput,
  SessionAliasRecord,
  SessionAliasSourceKind,
  SessionLifecycle,
  SessionMemberRole,
  SessionMembershipRecord,
  SessionRecord
} from './domain.js';
import type {
  CreateGoalInput,
  SessionGoalRecord,
  SessionGoalStore,
  UpdateGoalPatch
} from './goal-continuation.js';
import {
  sameDelegationIntent,
  type CreateDelegationInput,
  type CreateDelegationOutcome,
  type DelegationSettlement,
  type SessionDelegationRecord,
  type SessionDelegationStore,
  questionOffersOption,
  type SessionQuestionRecord
} from './delegation.js';
import {
  ITEM_PROJECTION_KIND,
  foldProjectedItem,
  type ItemProjectionSnapshot,
  type FoldOutcome,
  type ItemFoldInput,
  type SessionProjectionStore
} from './projection.js';
import type {
  AddMemberOutcome,
  AppendEventInput,
  AppendedEvent,
  BindRunOutcome,
  CreateSessionInput,
  EnsureSessionByAliasInput,
  LifecycleOutcome,
  RenameOutcome,
  SessionEventRow,
  SessionScope,
  SessionStore,
  SessionTenantScope,
  StopEpochOutcome
} from './ports.js';

/**
 * In-memory SessionStore for single-node, no-database setups (the same role
 * InMemoryRunStore plays for the run ledger). NOT a second authority: any
 * deployment that also runs the worker or more than one API process must use
 * SqlSessionStore. Sequencing semantics mirror the SQL store exactly, including
 * the one-live-root rule and idempotent event append by source event id.
 *
 * The state lives in a MemorySessionCore shared with InMemorySessionAdmission
 * — the in-process analogue of both PG stores reading the same tables.
 */

interface MemoryEventRow {
  sessionId: string;
  seq: number;
  eventId: string;
  schemaVersion: number;
  source: { kind: string; id: string; eventId: string };
  actor: { type: PrincipalType; id: string };
  cause?: unknown;
  itemId?: string | null;
  itemRevision?: number | null;
  audience?: 'members' | 'editors' | 'owner';
  type: string;
  payload: unknown;
  occurredAt: Date;
}

/** Mutable item row (the in-memory analogue of session_items). */
interface MemoryItemRow {
  itemId: string;
  sessionId: string;
  kind: SessionItemView['kind'];
  parentItemId: string | null;
  audience: 'members' | 'editors' | 'owner';
  revision: number;
  throughSeq: number;
  payload: Record<string, unknown>;
  updatedAt: Date;
}

/** Mutable delegation row (the in-memory analogue of session_delegations). */
interface MemoryDelegationRow extends SessionDelegationRecord {
  createdAt: Date;
  updatedAt: Date;
}

/** Exclusive resource claim (the analogue of session_delegation_resources). */
interface MemoryDelegationClaimRow {
  tenantId: string;
  sessionId: string;
  resourceKey: string;
  delegationId: string;
  releasedAt: Date | null;
}

/** Mutable question row (the analogue of session_questions). */
interface MemoryQuestionRow extends SessionQuestionRecord {
  createdAt: Date;
}

const LIVE_ROOT_STATUSES = new Set(['pending', 'running', 'canceling']);
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'canceled']);

/** Serialize work per session key (mirrors the session row lock). */
function keyed<T>(): (key: string, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return (key, fn) => {
    const prior = tails.get(key) ?? Promise.resolve();
    const next = prior.then(fn, fn);
    tails.set(
      key,
      next.catch(() => undefined)
    );
    return next;
  };
}

/**
 * In-process run registry: the analogue of the agent_runs columns the
 * unified path owns (session binding + status). Bound runs default to
 * 'pending', exactly like a freshly inserted ledger row.
 */
export class InMemoryRunRegistry {
  private readonly bindings = new Map<
    string,
    {
      sessionId: string;
      runRole: string;
      parentRunId: string | null;
      stopEpoch?: number | null;
      boundAt: number;
      inputId?: string;
    }
  >();
  private readonly statuses = new Map<string, string>();
  private counter = 0;

  bind(
    runId: string,
    binding: {
      inputId?: string;
      sessionId: string;
      runRole: string;
      parentRunId: string | null;
      stopEpoch?: number | null;
    }
  ): void {
    this.counter += 1;
    this.bindings.set(runId, { ...binding, boundAt: this.counter });
  }

  observe(runId: string, status: string): void {
    this.statuses.set(runId, status);
  }

  bindingOf(runId: string): {
    sessionId: string;
    runRole: string;
    parentRunId: string | null;
    stopEpoch?: number | null;
  } | null {
    const binding = this.bindings.get(runId);
    return binding ? { ...binding } : null;
  }

  statusOf(runId: string): string | null {
    if (!this.bindings.has(runId)) return null;
    return this.statuses.get(runId) ?? 'pending';
  }

  isTerminal(runId: string): boolean {
    const status = this.statusOf(runId);
    return status !== null && TERMINAL_RUN_STATUSES.has(status);
  }

  hasInputRun(sessionId: string, inputId: string): boolean {
    return [...this.bindings.values()].some(
      (binding) => binding.sessionId === sessionId && binding.inputId === inputId
    );
  }

  hasLiveInputRun(sessionId: string, inputId: string): boolean {
    return [...this.bindings.entries()].some(
      ([id, binding]) =>
        binding.sessionId === sessionId &&
        binding.inputId === inputId &&
        LIVE_ROOT_STATUSES.has(this.statuses.get(id) ?? 'pending')
    );
  }

  /** Latest live mainline (root/continuation, no parent, non-terminal). */
  liveRunIds(sessionId: string, beforeStopEpoch?: number): string[] {
    return [...this.bindings.entries()]
      .filter(
        ([id, binding]) =>
          binding.sessionId === sessionId &&
          (beforeStopEpoch === undefined ||
            binding.stopEpoch == null ||
            binding.stopEpoch < beforeStopEpoch) &&
          LIVE_ROOT_STATUSES.has(this.statuses.get(id) ?? 'pending')
      )
      .map(([id]) => id);
  }

  /** Latest mainline (root/continuation, no parent) binding, live OR settled. */
  mainlineOf(sessionId: string): { runId: string; status: string } | null {
    let found: { runId: string; status: string; boundAt: number } | null = null;
    for (const [runId, binding] of this.bindings) {
      if (binding.sessionId !== sessionId) continue;
      if (binding.runRole !== 'root' && binding.runRole !== 'continuation') continue;
      if (binding.parentRunId) continue;
      if (!found || binding.boundAt > found.boundAt) {
        found = { runId, status: this.statuses.get(runId) ?? 'pending', boundAt: binding.boundAt };
      }
    }
    return found ? { runId: found.runId, status: found.status } : null;
  }

  liveRootOf(sessionId: string): { runId: string; status: string } | null {
    let found: { runId: string; status: string; boundAt: number } | null = null;
    for (const [runId, binding] of this.bindings) {
      if (binding.sessionId !== sessionId) continue;
      if (binding.runRole !== 'root' && binding.runRole !== 'continuation') continue;
      if (binding.parentRunId) continue;
      const status = this.statuses.get(runId);
      // Unobserved bound runs are 'pending' (fresh ledger row), hence live.
      if (status !== undefined && !LIVE_ROOT_STATUSES.has(status)) continue;
      if (!found || binding.boundAt > found.boundAt) {
        found = { runId, status: status ?? 'pending', boundAt: binding.boundAt };
      }
    }
    return found ? { runId: found.runId, status: found.status } : null;
  }
}

export interface MemoryDraftRow {
  draftId: string;
  tenantId: string;
  actorId: string;
  submissionToken: string;
  consumedAt: Date | null;
  expiresAt: Date;
}

/** Shared in-process state: sessions, memberships, events, run registry, lock. */
export interface MemorySessionCore {
  readonly drafts: Map<string, MemoryDraftRow>;
  readonly sessions: Map<string, SessionRecord>;
  readonly aliases: Map<string, SessionAliasRecord>;
  readonly memberships: Map<string, SessionMembershipRecord>;
  readonly events: Map<string, MemoryEventRow[]>;
  /** Item projection rows, keyed by session id (mirrors session_items). */
  readonly items: Map<string, MemoryItemRow[]>;
  /** Projection watermarks, keyed `${sessionId}|${projectionKind}`. */
  readonly offsets: Map<string, number>;
  /** Goal rows, keyed by goal id (mirrors session_goals). */
  readonly goals: Map<string, SessionGoalRecord>;
  /** Delegation rows, keyed by delegation id (mirrors session_delegations). */
  readonly delegations: Map<string, MemoryDelegationRow>;
  /** Resource claims, keyed `${sessionId}|${resourceKey}`. */
  readonly delegationClaims: Map<string, MemoryDelegationClaimRow>;
  /** Question rows, keyed `${sessionId}|${questionId}` (mirrors session_questions). */
  readonly questions: Map<string, MemoryQuestionRow>;
  /** T8 debug-history index: session id → sealed debug agent + owning user. */
  readonly debugSessions: Map<string, { agentId: string; ownerId: string }>;
  readonly runs: InMemoryRunRegistry;
  readonly lock: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}

export function createMemorySessionCore(): MemorySessionCore {
  return {
    debugSessions: new Map(),
    drafts: new Map(),
    sessions: new Map(),
    aliases: new Map(),
    memberships: new Map(),
    events: new Map(),
    items: new Map(),
    offsets: new Map(),
    goals: new Map(),
    delegations: new Map(),
    delegationClaims: new Map(),
    questions: new Map(),
    runs: new InMemoryRunRegistry(),
    lock: keyed<unknown>() as <T>(key: string, fn: () => Promise<T>) => Promise<T>
  };
}

export class InMemorySessionStore
  implements SessionStore, SessionProjectionStore, SessionGoalStore, SessionDelegationStore
{
  private readonly core: MemorySessionCore;

  constructor(core?: MemorySessionCore) {
    this.core = core ?? createMemorySessionCore();
  }

  /** The shared core (for wiring the admission twin against the same state). */
  get sharedCore(): MemorySessionCore {
    return this.core;
  }

  // ---- Sessions -----------------------------------------------------------------------

  async getDraftId(
    scope: SessionTenantScope,
    actorId: string,
    token: string
  ): Promise<string | null> {
    return this.core.drafts.get(`${scope.tenantId}|${actorId}|${token}`)?.draftId ?? null;
  }

  async createFork(
    input: CreateSessionInput & {
      origin: NonNullable<SessionRecord['forkOrigin']>;
      expectedPolicyRevision: number;
      creationToken?: string;
    }
  ) {
    if (input.sessionId === input.origin.sourceSessionId)
      throw new SessionError('fork_identity_conflict', '分支必须使用新的会话身份。');
    return this.core.lock(`fork:${input.sessionId}`, async () => {
      const prior = this.core.sessions.get(input.sessionId);
      if (prior) {
        if (
          prior.tenantId !== input.tenantId ||
          prior.ownerType !== input.ownerType ||
          prior.ownerId !== input.ownerId ||
          !prior.forkOrigin ||
          !sameForkOrigin(prior.forkOrigin, input.origin)
        )
          throw new SessionError('fork_identity_conflict', '分支凭据冲突。');
        return { session: structuredClone(prior), replayed: true };
      }
      return this.core.lock(input.origin.sourceSessionId, async () => {
        const credential = input.creationToken
          ? this.core.drafts.get(`${input.tenantId}|${input.ownerId}|${input.creationToken}`)
          : null;
        if (
          input.creationToken &&
          (!credential || credential.consumedAt || credential.expiresAt <= input.now)
        )
          throw new SessionError('draft_expired', '分支创建凭据已失效。');
        const source = this.require({ tenantId: input.tenantId }, input.origin.sourceSessionId);
        const member = this.core.memberships.get(
          `${source.id}|${input.ownerType}|${input.ownerId}`
        );
        if (
          source.lifecycle === 'tombstoned' ||
          member?.status !== 'active' ||
          source.policyRevision !== input.expectedPolicyRevision
        )
          throw new SessionError('permission_denied', '分支来源授权已变化。');
        if (input.origin.throughSeq > Math.max(0, source.nextEventSeq - 1))
          throw new SessionError('invalid_request', '分支边界尚未存在。');
        if (credential) credential.consumedAt = input.now;
        const fork: SessionRecord = {
          id: input.sessionId,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          ownerType: input.ownerType,
          ownerId: input.ownerId,
          lifecycle: 'open',
          title: input.title,
          revision: 0,
          controlRevision: 0,
          policyRevision: 0,
          stopEpoch: 0,
          dispatchPaused: false,
          mainRunId: null,
          nextInputSeq: 1,
          nextEventSeq: 0,
          createdAt: input.now,
          updatedAt: input.now
        };
        this.core.sessions.set(fork.id, fork);
        this.core.memberships.set(`${fork.id}|${input.ownerType}|${input.ownerId}`, {
          id: newEntityId(),
          sessionId: fork.id,
          tenantId: input.tenantId,
          principalType: input.ownerType,
          principalId: input.ownerId,
          role: 'owner',
          historyGrant: true,
          historyFromInputSeq: null,
          status: 'active',
          policyRevision: 0,
          createdAt: input.now,
          updatedAt: input.now
        });
        const stored = fork;
        stored.forkOrigin = structuredClone(input.origin);
        stored.nextEventSeq = 1;
        const eventId = `fork:${fork.id}:of-source`;
        const sourceEvents = this.core.events.get(source.id) ?? [];
        sourceEvents.push({
          sessionId: source.id,
          seq: source.nextEventSeq++,
          eventId,
          schemaVersion: 1,
          source: { kind: 'session', id: source.id, eventId },
          actor: { type: input.ownerType, id: input.ownerId },
          type: 'session.forked',
          audience: 'owner',
          payload: { forkSessionId: fork.id, throughSeq: input.origin.throughSeq },
          occurredAt: input.now
        });
        this.core.events.set(source.id, sourceEvents);
        source.updatedAt = input.now;
        const forkEventId = `fork:${fork.id}:created`;
        this.core.events.set(fork.id, [
          {
            sessionId: fork.id,
            seq: 0,
            eventId: forkEventId,
            schemaVersion: 1,
            source: { kind: 'session', id: fork.id, eventId: forkEventId },
            actor: { type: input.ownerType, id: input.ownerId },
            type: 'fork.created',
            itemId: `fork:${fork.id}`,
            audience: 'members',
            payload: {
              sourceSessionId: source.id,
              throughSeq: input.origin.throughSeq,
              contextRef: input.origin.contextRef,
              sourceInputSeq: 1,
              summary: '已建立分支。'
            },
            occurredAt: input.now
          }
        ]);
        return { session: structuredClone(stored), replayed: false };
      });
    });
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const imported = input.importOrigin
      ? sessionImportOriginSchema.parse(input.importOrigin)
      : null;
    if (imported && (imported.sourceSessionId === input.sessionId || input.ownerType !== 'human'))
      throw new Error('session_import_identity_conflict');
    for (const alias of input.aliases ?? []) assertCurrentAliasKind(alias.sourceKind);
    return this.core.lock(input.sessionId, async () => {
      const existing = this.core.sessions.get(input.sessionId);
      if (existing) {
        if (existing.tenantId !== input.tenantId) {
          throw new SessionError('session_not_found', 'session id owned by another tenant');
        }
        if (
          imported &&
          (existing.ownerId !== input.ownerId ||
            existing.lifecycle === 'tombstoned' ||
            JSON.stringify(existing.importOrigin) !== JSON.stringify(imported))
        )
          throw new Error('session_import_identity_conflict');
        return existing;
      }
      const record: SessionRecord = {
        id: input.sessionId,
        importOrigin: imported,
        tenantId: input.tenantId,
        titleSource: input.titleSource ?? null,
        workspaceId: input.workspaceId,
        ownerType: input.ownerType,
        ownerId: input.ownerId,
        lifecycle: 'open',
        title: input.title,
        revision: 0,
        controlRevision: 0,
        policyRevision: 0,
        stopEpoch: 0,
        mainRunId: null,
        // Next seqs to allocate: inputs 1-based, events 0-based (PG defaults).
        nextInputSeq: 1,
        nextEventSeq: 0,
        createdAt: input.now,
        updatedAt: input.now
      };
      this.core.sessions.set(record.id, record);
      this.core.memberships.set(`${record.id}|${input.ownerType}|${input.ownerId}`, {
        id: newEntityId(),
        sessionId: record.id,
        tenantId: record.tenantId,
        principalType: input.ownerType,
        principalId: input.ownerId,
        role: 'owner',
        historyGrant: true,
        historyFromInputSeq: null,
        status: 'active',
        policyRevision: 0,
        createdAt: input.now,
        updatedAt: input.now
      });
      for (const alias of input.aliases ?? []) {
        this.core.aliases.set(`${input.tenantId}|${alias.sourceKind}|${alias.sourceId}`, {
          tenantId: input.tenantId,
          sourceKind: alias.sourceKind,
          sourceId: alias.sourceId,
          sessionId: record.id,
          createdAt: input.now
        });
      }
      return structuredClone(record);
    });
  }

  async ensureSessionByAlias(
    input: EnsureSessionByAliasInput
  ): Promise<{ session: SessionRecord; created: boolean }> {
    assertCurrentAliasKind(input.sourceKind);
    // Lock on the ALIAS key — not a session id that may not exist yet — so
    // concurrent find-or-create callers serialize exactly like the PG
    // advisory-xact-lock twin and converge on one session.
    const aliasKey = `${input.tenantId}|${input.sourceKind}|${input.sourceId}`;
    return this.core.lock(`alias:${aliasKey}`, async () => {
      const alias = this.core.aliases.get(aliasKey);
      if (alias) {
        const existing = this.core.sessions.get(alias.sessionId);
        if (!existing || existing.tenantId !== input.tenantId) {
          // Corruption, not a create signal: fail closed (PG twin behavior).
          throw new SessionError('session_not_found', 'alias points at a missing session');
        }
        return { session: { ...existing }, created: false };
      }
      const sessionId = newEntityId();
      const record: SessionRecord = {
        id: sessionId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        ownerType: input.ownerType,
        ownerId: input.ownerId,
        lifecycle: 'open',
        title: input.title,
        revision: 0,
        controlRevision: 0,
        policyRevision: 0,
        stopEpoch: 0,
        mainRunId: null,
        nextInputSeq: 1,
        nextEventSeq: 0,
        createdAt: input.now,
        updatedAt: input.now
      };
      this.core.sessions.set(record.id, record);
      this.core.memberships.set(`${record.id}|${input.ownerType}|${input.ownerId}`, {
        id: newEntityId(),
        sessionId: record.id,
        tenantId: record.tenantId,
        principalType: input.ownerType,
        principalId: input.ownerId,
        role: 'owner',
        historyGrant: true,
        historyFromInputSeq: null,
        status: 'active',
        policyRevision: 0,
        createdAt: input.now,
        updatedAt: input.now
      });
      this.core.aliases.set(aliasKey, {
        tenantId: input.tenantId,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        sessionId: record.id,
        createdAt: input.now
      });
      return { session: structuredClone(record), created: true };
    });
  }

  async getSession(scope: SessionTenantScope, sessionId: string): Promise<SessionRecord | null> {
    const record = this.core.sessions.get(sessionId);
    if (!record || record.tenantId !== scope.tenantId) return null;
    return { ...record };
  }

  async listForks(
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
  > {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    const forks: Array<{
      sessionId: string;
      title: string;
      lifecycle: string;
      throughSeq: number;
      updatedAt: Date;
    }> = [];
    for (const record of this.core.sessions.values()) {
      if (record.tenantId !== scope.tenantId) continue;
      if (record.forkOrigin?.sourceSessionId !== sessionId) continue;
      forks.push({
        sessionId: record.id,
        title: record.title,
        lifecycle: record.lifecycle,
        throughSeq: record.forkOrigin.throughSeq,
        updatedAt: record.updatedAt
      });
    }
    forks.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    return forks.slice(0, limit);
  }

  async resolveAlias(
    tenantId: string,
    sourceKind: SessionAliasSourceKind,
    sourceId: string
  ): Promise<SessionAliasRecord | null> {
    const alias = this.core.aliases.get(`${tenantId}|${sourceKind}|${sourceId}`);
    return alias ? { ...alias } : null;
  }

  async listSessions(
    scope: SessionScope,
    principalId: string,
    options?: {
      runningOnly?: boolean;
      attentionOnly?: boolean;
      sessionIds?: readonly string[];
      limit?: number;
      cursor?: string;
      subjects?: readonly { tenantId: string; userId: string }[];
    }
  ): Promise<{ sessions: SessionRecord[]; nextCursor: string | null }> {
    if (options?.runningOnly) throw new Error('Running session lookup requires the run ledger');
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    const subjects = options?.subjects ?? [{ tenantId: scope.tenantId, userId: principalId }];
    const memberships = [...this.core.memberships.values()].filter(
      (m) =>
        subjects.some(
          (subject) => subject.tenantId === m.tenantId && subject.userId === m.principalId
        ) &&
        m.principalType === 'human' &&
        m.status === 'active'
    );
    const principalIds = new Set(memberships.map((m) => m.sessionId));
    const history = new Set(
      memberships
        .filter((m) => m.historyGrant || m.historyFromInputSeq === 0)
        .map((m) => m.sessionId)
    );
    const all = [...this.core.sessions.values()]
      .filter(
        (s) =>
          s.workspaceId === scope.workspaceId &&
          s.lifecycle !== 'tombstoned' &&
          !this.core.debugSessions.has(s.id) &&
          principalIds.has(s.id) &&
          (!options?.sessionIds || options.sessionIds.includes(s.id)) &&
          (!options?.attentionOnly ||
            (s.lifecycle === 'open' &&
              (!!s.mainRunId ||
                (this.core.items.get(s.id) ?? []).some((row) =>
                  needsAttention(row.kind, row.payload)
                ) ||
                (this.core.events.get(s.id) ?? []).some(
                  (row) =>
                    row.itemId &&
                    attentionEvent(row.type) &&
                    row.seq > (this.core.offsets.get(`${s.id}|items`) ?? -1)
                ))))
      )
      .sort((a, b) =>
        a.updatedAt === b.updatedAt
          ? b.id.localeCompare(a.id)
          : b.updatedAt.getTime() - a.updatedAt.getTime()
      );
    let start = 0;
    if (options?.cursor) {
      const idx = all.findIndex((s) => s.id === options.cursor);
      start = idx >= 0 ? idx + 1 : all.length;
    }
    const page = all.slice(start, start + limit);
    const nextCursor =
      start + limit < all.length && page.length > 0 ? (page.at(-1)?.id ?? null) : null;
    return {
      sessions: page.map((s) => ({
        ...s,
        title: visibleSessionTitle(s.title, s.titleSource, history.has(s.id) ? 0 : undefined)
      })),
      nextCursor
    };
  }

  async listDebugSessions(
    scope: SessionScope,
    input: { agentId: string; ownerId: string; limit?: number }
  ): Promise<SessionRecord[]> {
    // T8 调试历史: only the sessions the admission index recorded for THIS
    // owner + agent — the mirror of the PG input_seq=1 ceiling join.
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    return [...this.core.sessions.values()]
      .filter(
        (s) =>
          s.tenantId === scope.tenantId &&
          s.workspaceId === scope.workspaceId &&
          s.lifecycle !== 'tombstoned' &&
          this.core.debugSessions.get(s.id)?.agentId === input.agentId &&
          this.core.debugSessions.get(s.id)?.ownerId === input.ownerId
      )
      .sort((a, b) =>
        a.updatedAt === b.updatedAt
          ? b.id.localeCompare(a.id)
          : b.updatedAt.getTime() - a.updatedAt.getTime()
      )
      .slice(0, limit)
      .map((s) => ({ ...s }));
  }

  async renameSession(
    scope: SessionTenantScope,
    sessionId: string,
    title: string,
    expectedRevision: number,
    now: Date,
    source: 'manual' | 'requested' | 'auto' | 'delegated' = 'manual'
  ): Promise<RenameOutcome> {
    return this.core.lock(sessionId, async () => {
      const record = this.require(scope, sessionId);
      if (record.revision !== expectedRevision) {
        return { outcome: 'revision_conflict', session: { ...record } };
      }
      record.title = title;
      record.titleSource = source;
      record.revision += 1;
      record.updatedAt = now;
      return { outcome: 'renamed', session: { ...record } };
    });
  }

  async setLifecycle(
    scope: SessionTenantScope,
    sessionId: string,
    lifecycle: SessionLifecycle,
    expectedRevision: number,
    now: Date
  ): Promise<LifecycleOutcome> {
    return this.core.lock(sessionId, async () => {
      const record = this.require(scope, sessionId);
      if (record.revision !== expectedRevision) {
        return { outcome: 'revision_conflict', session: { ...record } };
      }
      record.lifecycle = lifecycle;
      record.revision += 1;
      record.updatedAt = now;
      return { outcome: 'updated', session: { ...record } };
    });
  }

  async bumpStopEpoch(
    scope: SessionTenantScope,
    sessionId: string,
    expectedStopEpoch: number,
    now: Date,
    dispatchPaused = false
  ): Promise<StopEpochOutcome> {
    return this.core.lock(sessionId, async () => {
      const record = this.require(scope, sessionId);
      if (record.stopEpoch !== expectedStopEpoch) {
        return { outcome: 'stop_epoch_conflict', session: { ...record } };
      }
      record.stopEpoch += 1;
      record.dispatchPaused = dispatchPaused;
      record.controlRevision += 1;
      record.updatedAt = now;
      return { outcome: 'bumped', session: { ...record } };
    });
  }

  // ---- Membership -----------------------------------------------------------------------

  async addMembership(input: {
    sessionId: string;
    tenantId: string;
    principalType: PrincipalType;
    principalId: string;
    role: SessionMemberRole;
    historyGrant: boolean;
    historyFromInputSeq?: number | null;
    audit?: MembershipChangeAudit;
    now: Date;
  }): Promise<AddMemberOutcome> {
    return this.core.lock(input.sessionId, async () => {
      if (input.audit) {
        const session = this.require({ tenantId: input.tenantId }, input.sessionId);
        if (session.lifecycle !== 'open')
          throw new SessionError('session_not_writable', '会话不可写入。');
        this.assertMembershipActor(session, input.audit);
      }
      const key = `${input.sessionId}|${input.principalType}|${input.principalId}`;
      const existing = this.core.memberships.get(key);
      if (existing) {
        if (existing.status !== 'removed')
          return { outcome: 'duplicate', membership: { ...existing } };
        // Re-invite after revocation RE-ACTIVATES the tombstoned row under the
        // new role and boundary (twin parity with the PG ON CONFLICT DO UPDATE
        // ... WHERE status = 'removed' branch); revocation must not be a
        // permanent exile.
        const reactivated: SessionMembershipRecord = {
          ...existing,
          policyRevision: existing.policyRevision + 1,
          role: input.role,
          historyGrant: input.historyGrant,
          historyFromInputSeq: input.historyGrant ? null : (input.historyFromInputSeq ?? null),
          status: 'active',
          updatedAt: input.now
        };
        this.core.memberships.set(key, reactivated);
        const session = this.core.sessions.get(input.sessionId);
        if (session) {
          session.policyRevision += 1;
          session.updatedAt = input.now;
        }
        if (session && input.audit)
          this.recordMembershipEvent(session, reactivated, 'invited', input.audit, input.now);
        return { outcome: 'added', membership: { ...reactivated } };
      }
      const record: SessionMembershipRecord = {
        id: newEntityId(),
        sessionId: input.sessionId,
        tenantId: input.tenantId,
        principalType: input.principalType,
        principalId: input.principalId,
        role: input.role,
        historyGrant: input.historyGrant,
        historyFromInputSeq: input.historyFromInputSeq ?? null,
        status: 'active',
        policyRevision: 0,
        createdAt: input.now,
        updatedAt: input.now
      };
      this.core.memberships.set(key, record);
      const session = this.core.sessions.get(input.sessionId);
      if (session) {
        session.policyRevision += 1;
        session.updatedAt = input.now;
      }
      if (session && input.audit)
        this.recordMembershipEvent(session, record, 'invited', input.audit, input.now);
      return { outcome: 'added', membership: { ...record } };
    });
  }

  async removeMembership(
    scope: SessionTenantScope,
    sessionId: string,
    principalType: PrincipalType,
    principalId: string,
    now: Date,
    audit?: MembershipChangeAudit
  ): Promise<{ outcome: 'removed' | 'member_not_found' | 'last_owner' }> {
    return this.core.lock(sessionId, async () => {
      const current = this.require(scope, sessionId);
      const key = `${sessionId}|${principalType}|${principalId}`;
      const record = this.core.memberships.get(key);
      if (!record || record.status === 'removed') return { outcome: 'member_not_found' };
      if (audit)
        this.assertMembershipActor(current, audit, { type: principalType, id: principalId });
      if (record.role === 'owner' && record.status === 'active') {
        const owners = [...this.core.memberships.values()].filter(
          (m) =>
            m.sessionId === sessionId &&
            m.tenantId === scope.tenantId &&
            m.role === 'owner' &&
            m.status === 'active'
        );
        if (owners.length <= 1) return { outcome: 'last_owner' };
      }
      record.status = 'removed';
      record.updatedAt = now;
      const session = this.core.sessions.get(sessionId);
      if (session) {
        session.policyRevision += 1;
        session.updatedAt = now;
      }
      if (session && audit) this.recordMembershipEvent(session, record, 'removed', audit, now);
      return { outcome: 'removed' };
    });
  }

  private assertMembershipActor(
    session: SessionRecord,
    audit: MembershipChangeAudit,
    target?: { type: PrincipalType; id: string }
  ): void {
    const members = [...this.core.memberships.values()].filter(
      (member) => member.sessionId === session.id && member.tenantId === session.tenantId
    );
    const role = effectiveRole(members, audit.actor.type, audit.actor.id);
    if (
      !role ||
      !(
        roleAllows(role, 'member.manage') ||
        (audit.self && target?.type === audit.actor.type && target.id === audit.actor.id)
      )
    )
      throw new SessionError('permission_denied', '成员管理权限已失效。');
  }

  private recordMembershipEvent(
    session: SessionRecord,
    member: SessionMembershipRecord,
    kind: 'invited' | 'removed',
    audit: MembershipChangeAudit,
    now: Date
  ): void {
    const event = membershipEvent(member, kind, session.policyRevision, audit, now);
    const log = this.core.events.get(session.id) ?? [];
    log.push({
      ...event,
      sessionId: session.id,
      seq: session.nextEventSeq++,
      schemaVersion: 1,
      itemId: null,
      itemRevision: null,
      audience: 'members'
    });
    this.core.events.set(session.id, log);
  }

  async listMemberships(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<SessionMembershipRecord[]> {
    // Twin parity with PG: an unknown session is an empty roster, not a
    // throw — SessionParticipants.list turns that into the no-oracle 404.
    return [...this.core.memberships.values()]
      .filter((m) => m.sessionId === sessionId && m.tenantId === scope.tenantId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((m) => ({ ...m }));
  }

  // ---- Run binding ------------------------------------------------------------------------

  async bindRun(
    scope: SessionTenantScope,
    input: RunBindingInput,
    now: Date
  ): Promise<BindRunOutcome> {
    return this.core.lock(input.sessionId, async () => {
      const session = this.require(scope, input.sessionId);
      const existing = this.core.runs.bindingOf(input.runId);
      if (existing && existing.sessionId !== input.sessionId) {
        throw new SessionError(
          'run_already_bound',
          `run ${input.runId} already bound to session ${existing.sessionId}`
        );
      }
      if ((input.runRole === 'root' || input.runRole === 'continuation') && !input.parentRunId) {
        // Twin parity with the PG partial unique index: a run re-binding as
        // the live root it already is must converge as a no-op 'bound' (its
        // own index entry cannot violate itself) — otherwise the native
        // entry's replay loop would spin into its honest-throw branch. Only a
        // DIFFERENT run holding the slot maps to live_root_exists.
        const live = this.core.runs.liveRootOf(input.sessionId);
        if (live && live.runId !== input.runId) {
          return { outcome: 'live_root_exists', runId: input.runId };
        }
      }
      this.core.runs.bind(input.runId, {
        ...(input.inputId ? { inputId: input.inputId } : {}),
        sessionId: input.sessionId,
        runRole: input.runRole,
        parentRunId: input.parentRunId ?? null,
        stopEpoch: existing ? (existing.stopEpoch ?? null) : (input.stopEpoch ?? session.stopEpoch)
      });
      session.updatedAt = now;
      return { outcome: 'bound', runId: input.runId };
    });
  }

  async setMainRun(
    scope: SessionTenantScope,
    sessionId: string,
    runId: string | null
  ): Promise<void> {
    this.require(scope, sessionId).mainRunId = runId;
  }

  /** Test/support hook: record a run's ledger status for live-root checks. */
  observeRunStatus(runId: string, status: string): void {
    this.core.runs.observe(runId, status);
  }

  // ---- Event stream -------------------------------------------------------------------------

  async appendEvents(
    scope: SessionTenantScope,
    sessionId: string,
    events: readonly AppendEventInput[]
  ): Promise<AppendedEvent[]> {
    events = events
      .map(prepareProcessEvent)
      .map((event) => prepareConversationEvent(event, sessionId));
    return this.core.lock(sessionId, async () => {
      const record = this.require(scope, sessionId);
      const log = [...(this.core.events.get(sessionId) ?? [])];
      let nextEventSeq = record.nextEventSeq;
      const appended: AppendedEvent[] = [];
      const processGuard = new ProcessAppendGuard();
      for (const event of events) {
        const existing = log.find(
          (row) =>
            row.source.kind === event.source.kind && row.source.eventId === event.source.eventId
        );
        if (existing) {
          assertProcessReplay(existing, event);
          appended.push({ ...existing });
          continue;
        }
        await processGuard.accept(
          event,
          async (itemId, version) =>
            log.find((row) => {
              const stamp = (
                row.payload as { processSource?: { generation: number; revision: number } } | null
              )?.processSource;
              return (
                row.itemId === itemId &&
                row.type === 'process.updated' &&
                !!stamp &&
                (!version ||
                  (stamp.generation === version.generation && stamp.revision === version.revision))
              );
            }) ?? null
        );
        const row: MemoryEventRow = {
          sessionId,
          seq: nextEventSeq,
          eventId: event.eventId,
          schemaVersion: 1,
          source: event.source,
          actor: event.actor,
          cause: event.cause,
          itemId: event.itemId ?? null,
          itemRevision: event.itemRevision ?? null,
          audience: event.audience ?? 'members',
          type: event.type,
          payload: event.payload,
          occurredAt: event.occurredAt
        };
        log.push(row);
        nextEventSeq += 1;
        appended.push({ ...row });
      }
      this.core.events.set(sessionId, log);
      record.nextEventSeq = nextEventSeq;
      record.updatedAt = new Date();
      return appended;
    });
  }

  async listEvents(
    scope: SessionTenantScope,
    sessionId: string,
    options: { afterSeq?: number; limit?: number }
  ): Promise<{ events: SessionEventRow[]; lastSeq: number }> {
    this.require(scope, sessionId);
    const log = this.core.events.get(sessionId) ?? [];
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const events = log
      .filter((row) => row.seq > (options.afterSeq ?? -1))
      .slice(0, limit)
      .map((row) => this.toEventRow(row));
    return { events, lastSeq: events.at(-1)?.seq ?? options.afterSeq ?? -1 };
  }

  async listItemEvents(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[],
    throughSeq: number
  ): Promise<SessionEventRow[]> {
    this.require(scope, sessionId);
    const ids = new Set(itemIds);
    return (this.core.events.get(sessionId) ?? [])
      .filter((row) => row.itemId && ids.has(row.itemId) && row.seq <= throughSeq)
      .map((row) => this.toEventRow(row));
  }

  async eventHead(scope: SessionTenantScope, sessionId: string): Promise<number> {
    const record = this.require(scope, sessionId);
    return Math.max(0, record.nextEventSeq - 1);
  }

  // ---- Item projection --------------------------------------------------------

  async foldItemEvent(
    scope: SessionTenantScope,
    sessionId: string,
    fold: ItemFoldInput
  ): Promise<FoldOutcome> {
    return this.core.lock(sessionId, async () => {
      this.require(scope, sessionId);
      const rows = this.core.items.get(sessionId) ?? [];
      this.core.items.set(sessionId, rows);
      const existing = rows.find((row) => row.itemId === fold.itemId);
      const updated = foldProjectedItem(existing, fold);
      if (!updated) return { folded: false, revision: existing!.revision };
      const row = { ...updated, sessionId, updatedAt: fold.now };
      if (existing) Object.assign(existing, row);
      else rows.push(row);
      return { folded: true, revision: updated.revision };
    });
  }

  async readItemEvidence(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[]
  ): Promise<SessionItemEvidence[]> {
    this.require(scope, sessionId);
    const selected = new Set(itemIds);
    return (this.core.items.get(sessionId) ?? [])
      .filter((row) => selected.has(row.itemId))
      .map((row) => sessionItemEvidence(this.toItemView(row)));
  }

  async listProjectFileReceipts(scope: SessionTenantScope, sessionId: string) {
    const session = this.require(scope, sessionId);
    return (this.core.items.get(sessionId) ?? [])
      .filter((row) => {
        const payload = row.payload as { status?: string; tool?: string } | null;
        return (
          row.kind === 'call' &&
          payload?.status === 'succeeded' &&
          typeof payload.tool === 'string' &&
          ['workspace.files.write', 'workspace.files.edit'].includes(
            currentCapabilityId(payload.tool)
          ) &&
          !itemInRecovery(session.conversationRecovery, row.payload, row.throughSeq)
        );
      })
      .sort((left, right) => left.throughSeq - right.throughSeq)
      .map((row) => ({ item: this.toItemView(row), updatedAt: row.updatedAt.toISOString() }));
  }

  async listItems(
    scope: SessionTenantScope,
    sessionId: string,
    options?: {
      limit?: number;
      afterSeq?: number;
      beforeSeq?: number;
      actionableOnly?: boolean;
      activePluginsOnly?: boolean;
      attentionOnly?: boolean;
      compactedOnly?: boolean;
      itemIds?: readonly string[];
    }
  ): Promise<SessionItemView[]> {
    this.require(scope, sessionId);
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 1000);
    return (this.core.items.get(sessionId) ?? [])
      .filter(
        (row) =>
          !itemInRecovery(
            this.core.sessions.get(sessionId)?.conversationRecovery,
            row.payload,
            row.throughSeq
          )
      )
      .filter(
        (row) =>
          (!options?.compactedOnly ||
            (row.payload as { compacted?: boolean })?.compacted === true) &&
          (options?.itemIds === undefined || options.itemIds.includes(row.itemId)) &&
          row.throughSeq > (options?.afterSeq ?? -1) &&
          row.throughSeq < (options?.beforeSeq ?? Number.MAX_SAFE_INTEGER)
      )
      .filter((row) => {
        if (options?.activePluginsOnly) {
          const state = (row.payload as { pluginLifecycle?: { state?: string } } | null)
            ?.pluginLifecycle?.state;
          if (
            row.kind !== 'call' ||
            !['pending', 'mounting', 'mounted', 'releasing'].includes(state ?? '')
          )
            return false;
        }
        if (options?.attentionOnly && !needsAttention(row.kind, row.payload)) return false;
        if (!options?.actionableOnly) return true;
        const payload = row.payload as { status?: string; approval?: { status?: string } } | null;
        return (
          (row.kind === 'question' && payload?.status === 'open') ||
          (row.kind === 'call' && payload?.approval?.status === 'pending')
        );
      })
      .sort((a, b) =>
        options?.beforeSeq === undefined ? a.throughSeq - b.throughSeq : b.throughSeq - a.throughSeq
      )
      .slice(0, limit)
      .map((row) => {
        const view = this.toItemView(row);
        const payload = view.payload as { inputId?: string } | null;
        const inputId =
          payload?.inputId ?? (row.itemId.startsWith('input:') ? row.itemId.slice(6) : null);
        if (
          view.kind === 'user_message' &&
          inputId &&
          [...this.core.questions.values()].some(
            (q) =>
              q.tenantId === scope.tenantId &&
              q.sessionId === sessionId &&
              q.followUpInputId === inputId
          )
        )
          return { ...view, payload: { ...payload, origin: 'question-answer' } };
        return view;
      });
  }

  async projectionOffset(
    scope: SessionTenantScope,
    sessionId: string,
    kind: string
  ): Promise<number> {
    this.require(scope, sessionId);
    return this.core.offsets.get(`${sessionId}|${kind}`) ?? -1;
  }

  async advanceProjectionOffset(
    scope: SessionTenantScope,
    sessionId: string,
    kind: string,
    throughSeq: number,
    _now: Date
  ): Promise<void> {
    return this.core.lock(sessionId, async () => {
      this.require(scope, sessionId);
      const key = `${sessionId}|${kind}`;
      this.core.offsets.set(key, Math.max(this.core.offsets.get(key) ?? -1, throughSeq));
    });
  }

  async reconcileItemProjection(
    scope: SessionTenantScope,
    sessionId: string,
    snapshot: ItemProjectionSnapshot
  ) {
    return this.core.lock(sessionId, async () => {
      if (this.require(scope, sessionId).nextEventSeq !== snapshot.nextEventSeq) return false;
      this.core.items.set(
        sessionId,
        snapshot.items.map((row) => ({ ...row, sessionId, updatedAt: snapshot.now }))
      );
      this.core.offsets.set(`${sessionId}|${ITEM_PROJECTION_KIND}`, snapshot.through);
      return true;
    });
  }

  async resetItemProjection(scope: SessionTenantScope, sessionId: string): Promise<void> {
    return this.core.lock(sessionId, async () => {
      this.require(scope, sessionId);
      this.core.items.delete(sessionId);
      this.core.offsets.delete(`${sessionId}|${ITEM_PROJECTION_KIND}`);
    });
  }

  // ---- Goals --------------------------------------------------------------------

  async createGoal(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateGoalInput
  ): Promise<SessionGoalRecord> {
    return this.core.lock(sessionId, async () => {
      const session = this.require(scope, sessionId);
      const existing = this.core.goals.get(input.goalId);
      if (existing) {
        if (
          existing.tenantId !== scope.tenantId ||
          existing.sessionId !== sessionId ||
          (input.authorization &&
            (existing.authorization?.principalId !== input.authorization.principalId ||
              existing.authorization?.creationDigest !== input.authorization.creationDigest))
        )
          throw new SessionError('goal_revision_conflict', '目标创建凭据已用于其他内容。');
        return structuredClone(existing);
      }
      const credential = input.creationToken
        ? this.core.drafts.get(
            `${scope.tenantId}|${input.authorization?.principalId}|${input.creationToken}`
          )
        : null;
      if (
        input.creationToken &&
        (!credential || credential.consumedAt || credential.expiresAt <= input.now)
      )
        throw new SessionError('draft_expired', '目标创建凭据已失效。');
      if (input.authorization) {
        const role = effectiveRole(
          [...this.core.memberships.values()].filter((member) => member.sessionId === sessionId),
          'human',
          input.authorization.principalId
        );
        if (
          session.lifecycle !== 'open' ||
          session.dispatchPaused ||
          session.stopEpoch !== input.stopEpoch ||
          session.policyRevision !== input.authorization.policyRevision ||
          !role ||
          !roleAllows(role, 'input.submit')
        )
          throw new SessionError('goal_authorization_required', '目标授权或会话状态已变化。');
      }
      const record: SessionGoalRecord = {
        id: input.goalId,
        sessionId,
        tenantId: scope.tenantId,
        revision: 0,
        objective: input.objective,
        status: 'active',
        nextWake: input.nextWake ?? null,
        stopEpoch: input.stopEpoch,
        quota: input.quota ?? null,
        continuationPolicy: input.continuationPolicy ?? null,
        authorization: input.authorization ? structuredClone(input.authorization) : null,
        createdAt: input.now,
        updatedAt: input.now
      };
      this.core.goals.set(input.goalId, record);
      if (credential) credential.consumedAt = input.now;
      return structuredClone(record);
    });
  }

  async updateGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string,
    patch: UpdateGoalPatch
  ): Promise<SessionGoalRecord> {
    return this.core.lock(sessionId, async () => {
      this.require(scope, sessionId);
      const record = this.core.goals.get(goalId);
      if (!record || record.sessionId !== sessionId || record.tenantId !== scope.tenantId) {
        throw new SessionError('goal_not_found', `goal ${goalId} not found`);
      }
      if (record.revision !== patch.expectedRevision) {
        throw new SessionError(
          'goal_revision_conflict',
          `goal ${goalId} moved from revision ${patch.expectedRevision} to ${record.revision}`
        );
      }
      if (patch.sessionFence) {
        const session = this.require(scope, sessionId);
        const fence = patch.sessionFence;
        if (
          session.lifecycle !== 'open' ||
          session.dispatchPaused ||
          session.policyRevision !== fence.policyRevision ||
          session.controlRevision !== fence.controlRevision ||
          session.stopEpoch !== fence.stopEpoch ||
          session.nextInputSeq !== fence.nextInputSeq
        )
          throw new SessionError('goal_revision_conflict', '目标完成依据已过期。');
      }
      record.revision += 1;
      if (patch.completion !== undefined) record.completion = structuredClone(patch.completion);
      if (patch.status !== undefined) record.status = patch.status;
      if (patch.attention !== undefined) record.attention = structuredClone(patch.attention);
      if (patch.authorization !== undefined)
        record.authorization = structuredClone(patch.authorization);
      if (patch.nextWake !== undefined) record.nextWake = patch.nextWake;
      if (patch.stopEpoch !== undefined) record.stopEpoch = patch.stopEpoch;
      record.updatedAt = patch.now;
      for (const event of [...(patch.event ? [patch.event] : []), ...(patch.events ?? [])]) {
        const session = this.require(scope, sessionId);
        const log = this.core.events.get(sessionId) ?? [];
        this.core.events.set(sessionId, log);
        if (
          !log.some(
            (row) =>
              row.source.kind === event.source.kind && row.source.eventId === event.source.eventId
          )
        ) {
          log.push({
            ...event,
            sessionId,
            seq: session.nextEventSeq++,
            schemaVersion: 1,
            itemId: event.itemId ?? null,
            itemRevision: event.itemRevision ?? null,
            audience: event.audience ?? 'members'
          });
        }
      }
      return structuredClone(record);
    });
  }

  async getGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string
  ): Promise<SessionGoalRecord | null> {
    const record = this.core.goals.get(goalId);
    if (!record || record.sessionId !== sessionId || record.tenantId !== scope.tenantId) {
      return null;
    }
    return structuredClone(record);
  }

  async listGoals(scope: SessionTenantScope, sessionId: string): Promise<SessionGoalRecord[]> {
    this.require(scope, sessionId);
    return [...this.core.goals.values()]
      .filter((goal) => goal.sessionId === sessionId && goal.tenantId === scope.tenantId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((goal) => structuredClone(goal));
  }

  async listDueGoals(
    now: Date,
    limit: number
  ): Promise<Array<{ tenantId: string; sessionId: string; goal: SessionGoalRecord }>> {
    return [...this.core.goals.values()]
      .filter((goal) => goal.status === 'active' && goal.nextWake !== null && goal.nextWake <= now)
      .sort((a, b) => (a.nextWake?.getTime() ?? 0) - (b.nextWake?.getTime() ?? 0))
      .slice(0, limit)
      .map((goal) => ({
        tenantId: goal.tenantId,
        sessionId: goal.sessionId,
        goal: structuredClone(goal)
      }));
  }

  // ---- Delegations + questions ---------------------------------------------------

  async createDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateDelegationInput
  ): Promise<CreateDelegationOutcome> {
    return this.core.lock(sessionId, async () => {
      this.require(scope, sessionId);
      const existing = this.core.delegations.get(input.delegationId);
      if (existing) {
        if (
          existing.tenantId !== scope.tenantId ||
          existing.sessionId !== sessionId ||
          !sameDelegationIntent(existing, input)
        )
          throw new SessionError('delegation_identity_conflict', '委托凭据已用于其他内容。');
        return { outcome: 'replay' as const };
      }
      // Exclusive claims under the session lock (mirrors the PG claim insert).
      if (
        input.maxChildren !== undefined &&
        [...this.core.delegations.values()].filter(
          (row) =>
            row.sessionId === sessionId &&
            row.tenantId === scope.tenantId &&
            row.parentRunId === input.parentRunId
        ).length >= input.maxChildren
      )
        return { outcome: 'max_children' as const };
      for (const resourceKey of input.resourceKeys) {
        const claim = this.core.delegationClaims.get(`${sessionId}|${resourceKey}`);
        if (claim && claim.releasedAt === null) {
          return { outcome: 'resource_conflict' as const, resourceKey, heldBy: claim.delegationId };
        }
      }
      const now = input.now;
      const row: MemoryDelegationRow = {
        id: input.delegationId,
        sessionId,
        tenantId: scope.tenantId,
        parentRunId: input.parentRunId,
        childRunId: null,
        kind: input.kind,
        taskPrompt: input.taskPrompt,
        resultSchema: input.resultSchema,
        context: input.context,
        recoveryCapability: input.recoveryCapability,
        depth: input.depth,
        resourceKeys: [...input.resourceKeys],
        waitFor: [...input.waitFor],
        state: 'pending',
        result: null,
        resultDigest: null,
        resultValid: null,
        failure: null,
        createdByType: input.createdByType,
        createdById: input.createdById,
        authorityCeiling: input.authorityCeiling,
        // EC-06a seam: the memory twin must carry the routing fact too —
        // dropping it makes a remote-owned row look locally owned.
        executionScope: input.executionScope ?? null,
        createdAt: now,
        updatedAt: now
      };
      this.core.delegations.set(input.delegationId, row);
      for (const resourceKey of input.resourceKeys) {
        this.core.delegationClaims.set(`${sessionId}|${resourceKey}`, {
          tenantId: scope.tenantId,
          sessionId,
          resourceKey,
          delegationId: input.delegationId,
          releasedAt: null
        });
      }
      return { outcome: 'created' as const };
    });
  }

  async getDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string
  ): Promise<SessionDelegationRecord | null> {
    const row = this.core.delegations.get(delegationId);
    if (!row || row.sessionId !== sessionId || row.tenantId !== scope.tenantId) return null;
    return { ...row, resourceKeys: [...row.resourceKeys], waitFor: [...row.waitFor] };
  }

  async listDelegations(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<SessionDelegationRecord[]> {
    this.require(scope, sessionId);
    return [...this.core.delegations.values()]
      .filter((row) => row.sessionId === sessionId && row.tenantId === scope.tenantId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((row) => ({ ...row, resourceKeys: [...row.resourceKeys], waitFor: [...row.waitFor] }));
  }

  async scanSessionsWithActiveDelegations(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    const sessions = this.core.sessions;
    const targets = new Map<string, { sessionId: string; tenantId: string }>();
    for (const row of this.core.delegations.values()) {
      if (row.state !== 'pending' && row.state !== 'dispatched') continue;
      const session = sessions.get(row.sessionId);
      if (!session || session.tenantId !== row.tenantId) continue;
      if (session.lifecycle !== 'open') continue;
      targets.set(row.sessionId, { sessionId: row.sessionId, tenantId: row.tenantId });
    }
    return [...targets.values()]
      .filter((target) => afterSessionId === undefined || target.sessionId > afterSessionId)
      .sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
      .slice(0, limit);
  }

  async scanSessionsWithOutboundDelegations(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]> {
    // F-B: outbound counterpart — executionScope names a remote target on
    // this twin (a local row carries NULL). No session join and no lifecycle
    // filter: a closed parent session's SENT orders still owe convergence.
    const targets = new Map<string, { sessionId: string; tenantId: string }>();
    for (const row of this.core.delegations.values()) {
      if (row.state !== 'pending' && row.state !== 'dispatched') continue;
      if (row.executionScope == null) continue;
      targets.set(row.sessionId, { sessionId: row.sessionId, tenantId: row.tenantId });
    }
    return [...targets.values()]
      .filter((target) => afterSessionId === undefined || target.sessionId > afterSessionId)
      .sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
      .slice(0, limit);
  }

  async delegationOfChildRun(
    scope: SessionTenantScope,
    sessionId: string,
    childRunId: string
  ): Promise<SessionDelegationRecord | null> {
    const row = [...this.core.delegations.values()].find(
      (candidate) =>
        candidate.childRunId === childRunId &&
        candidate.sessionId === sessionId &&
        candidate.tenantId === scope.tenantId
    );
    return row ? { ...row, resourceKeys: [...row.resourceKeys], waitFor: [...row.waitFor] } : null;
  }

  async countActiveByParent(
    scope: SessionTenantScope,
    sessionId: string,
    parentRunId: string
  ): Promise<number> {
    return [...this.core.delegations.values()].filter(
      (row) =>
        row.sessionId === sessionId &&
        row.tenantId === scope.tenantId &&
        row.parentRunId === parentRunId
    ).length;
  }

  async attachChildRun(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    childRunId: string,
    now: Date
  ): Promise<'attached' | 'already' | 'not_found'> {
    return this.core.lock(sessionId, async () => {
      const row = this.core.delegations.get(delegationId);
      if (!row || row.sessionId !== sessionId || row.tenantId !== scope.tenantId) {
        return 'not_found' as const;
      }
      if (row.childRunId === childRunId) return 'already' as const;
      if (row.childRunId !== null || ['settled', 'failed', 'canceled'].includes(row.state))
        return 'not_found' as const;
      row.childRunId = childRunId;
      row.state = 'dispatched';
      row.updatedAt = now;
      return 'attached' as const;
    });
  }

  async setDelegationState(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    state: SessionDelegationRecord['state'],
    now: Date
  ): Promise<SessionDelegationRecord | null> {
    return this.core.lock(sessionId, async () => {
      const row = this.core.delegations.get(delegationId);
      if (!row || row.sessionId !== sessionId || row.tenantId !== scope.tenantId) return null;
      if (['settled', 'failed', 'canceled'].includes(row.state))
        return { ...row, resourceKeys: [...row.resourceKeys], waitFor: [...row.waitFor] };
      row.state = state;
      row.updatedAt = now;
      return { ...row, resourceKeys: [...row.resourceKeys], waitFor: [...row.waitFor] };
    });
  }

  async settleDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    settlement: DelegationSettlement,
    now: Date
  ): Promise<SessionDelegationRecord | null> {
    return this.core.lock(sessionId, async () => {
      const row = this.core.delegations.get(delegationId);
      if (!row || row.sessionId !== sessionId || row.tenantId !== scope.tenantId) return null;
      if (['settled', 'failed', 'canceled'].includes(row.state)) return null;
      row.state = settlement.status;
      if (settlement.status === 'settled') {
        row.result = settlement.result;
        row.resultDigest = settlement.resultDigest;
        row.resultValid = settlement.resultValid;
        row.failure = null;
      } else {
        row.result = null;
        row.resultDigest = null;
        row.resultValid = null;
        row.failure = settlement.failure;
      }
      row.updatedAt = now;
      // Abandoning the final waiter releases its question without fabricating
      // a human answer. Questions shared by a live sibling remain blocking.
      if (settlement.status === 'canceled' && settlement.failure.code === 'user_abandoned') {
        for (const question of this.core.questions.values()) {
          if (
            question.sessionId !== sessionId ||
            question.tenantId !== scope.tenantId ||
            question.status !== 'asked' ||
            !question.waitingDelegationIds.includes(delegationId)
          )
            continue;
          const liveWaiter = question.waitingDelegationIds.some((id) => {
            const target = this.core.delegations.get(id);
            return target && !['settled', 'failed', 'canceled'].includes(target.state);
          });
          if (!liveWaiter) question.blocking = 'none';
        }
      }
      // Release this delegation's claims (settled delegations hold nothing).
      for (const resourceKey of row.resourceKeys) {
        const claim = this.core.delegationClaims.get(`${sessionId}|${resourceKey}`);
        if (claim && claim.delegationId === delegationId) claim.releasedAt = now;
      }
      return { ...row, resourceKeys: [...row.resourceKeys], waitFor: [...row.waitFor] };
    });
  }

  async createQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    input: {
      questionId: string;
      sourceKey?: string;
      responseMode?: 'continue' | 'respond';
      question: string;
      options: SessionQuestionRecord['options'];
      blocking: SessionQuestionRecord['blocking'];
      askedByRun: string | null;
      sourceInputSeq?: number | null;
      waitingDelegationIds: readonly string[];
      now: Date;
    }
  ): Promise<
    | { outcome: 'created'; record: SessionQuestionRecord }
    | { outcome: 'duplicate'; record: SessionQuestionRecord }
  > {
    return this.core.lock(sessionId, async () => {
      this.require(scope, sessionId);
      const key = `${sessionId}|${input.questionId}`;
      const existing =
        this.core.questions.get(key) ??
        (input.sourceKey
          ? [...this.core.questions.values()].find(
              (q) =>
                q.tenantId === scope.tenantId &&
                q.sessionId === sessionId &&
                q.sourceKey === input.sourceKey
            )
          : undefined);
      if (existing) return { outcome: 'duplicate' as const, record: { ...existing } };
      const row: MemoryQuestionRow = {
        tenantId: scope.tenantId,
        sessionId,
        questionId: input.questionId,
        sourceKey: input.sourceKey ?? null,
        responseMode: input.responseMode ?? 'continue',
        question: input.question,
        options: input.options ? [...input.options] : null,
        blocking: input.blocking,
        askedByRun: input.askedByRun,
        sourceInputSeq: input.sourceInputSeq ?? null,
        waitingDelegationIds: [...input.waitingDelegationIds],
        status: 'asked',
        answer: null,
        answeredByType: null,
        answeredById: null,
        answeredAt: null,
        followUpInputId: null,
        followUpRequested: false,
        answerEffectsPending: false,
        answerRecoveryAfter: null,
        createdAt: input.now
      };
      this.core.questions.set(key, row);
      return { outcome: 'created' as const, record: { ...row } };
    });
  }

  async getQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string
  ): Promise<SessionQuestionRecord | null> {
    const row = this.core.questions.get(`${sessionId}|${questionId}`);
    if (!row || row.tenantId !== scope.tenantId) return null;
    return { ...row, waitingDelegationIds: [...row.waitingDelegationIds] };
  }

  async listQuestions(
    scope: SessionTenantScope,
    sessionId: string,
    options?: { status?: 'asked' | 'answered' }
  ): Promise<SessionQuestionRecord[]> {
    this.require(scope, sessionId);
    return [...this.core.questions.values()]
      .filter(
        (row) =>
          row.sessionId === sessionId &&
          row.tenantId === scope.tenantId &&
          (options?.status ? row.status === options.status : true)
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((row) => ({ ...row, waitingDelegationIds: [...row.waitingDelegationIds] }));
  }

  async answerQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    answer: unknown,
    actor: { type: PrincipalType; id: string },
    now: Date,
    followUpRequested = true
  ): Promise<'answered' | 'replay' | 'answer_conflict' | 'not_found' | 'permission_denied'> {
    return this.answerQuestions(
      scope,
      sessionId,
      [{ questionId, answer }],
      actor,
      now,
      followUpRequested
    );
  }

  async answerQuestions(
    scope: SessionTenantScope,
    sessionId: string,
    answers: readonly { questionId: string; answer: unknown }[],
    actor: { type: PrincipalType; id: string },
    now: Date,
    followUpRequested = true
  ): Promise<'answered' | 'replay' | 'answer_conflict' | 'not_found' | 'permission_denied'> {
    return this.core.lock(sessionId, async () => {
      const updates: SessionQuestionRecord[] = [];
      for (const { questionId, answer } of answers) {
        const row = this.core.questions.get(`${sessionId}|${questionId}`);
        if (!row || row.tenantId !== scope.tenantId) return 'not_found' as const;
        const session = this.core.sessions.get(sessionId);
        const member = this.core.memberships.get(`${sessionId}|${actor.type}|${actor.id}`);
        if (
          !session ||
          !member ||
          member.status !== 'active' ||
          !roleAllows(member.role, 'interaction.respond') ||
          (!roleAllows(member.role, 'input.submit') &&
            !questionOffersOption(row.options, answer)) ||
          (member.role !== 'owner' &&
            !member.historyGrant &&
            (row.sourceInputSeq == null ||
              row.sourceInputSeq < (member.historyFromInputSeq ?? session.nextInputSeq))) ||
          (row.status === 'asked' && session.lifecycle !== 'open')
        )
          return 'permission_denied' as const;
        if (row.status === 'answered') {
          if (JSON.stringify(row.answer) !== JSON.stringify(answer))
            return 'answer_conflict' as const;
          continue;
        }
        updates.push(row);
      }
      for (const row of updates) {
        row.status = 'answered';
        row.answer = answers.find((entry) => entry.questionId === row.questionId)!.answer;
        row.answeredByType = actor.type;
        row.answeredById = actor.id;
        row.answeredAt = now;
        row.followUpRequested = followUpRequested;
        row.answerEffectsPending = true;
        row.answerRecoveryAfter = now;
      }
      return updates.length ? ('answered' as const) : ('replay' as const);
    });
  }

  async setFollowUpInput(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    inputId: string
  ): Promise<void> {
    return this.core.lock(sessionId, async () => {
      const row = this.core.questions.get(`${sessionId}|${questionId}`);
      if (!row || row.tenantId !== scope.tenantId) return;
      if (row.followUpInputId === null) row.followUpInputId = inputId;
    });
  }

  async scanPendingQuestionEffects(
    limit: number,
    now: Date
  ): Promise<
    readonly {
      sessionId: string;
      tenantId: string;
      questionId: string;
    }[]
  > {
    return [...this.core.questions.values()]
      .filter(
        (row) =>
          row.status === 'answered' &&
          row.answerEffectsPending &&
          (!row.answerRecoveryAfter || row.answerRecoveryAfter <= now)
      )
      .sort(
        (a, b) =>
          (a.answerRecoveryAfter?.getTime() ?? 0) - (b.answerRecoveryAfter?.getTime() ?? 0) ||
          (a.answeredAt?.getTime() ?? 0) - (b.answeredAt?.getTime() ?? 0) ||
          a.sessionId.localeCompare(b.sessionId) ||
          a.questionId.localeCompare(b.questionId)
      )
      .slice(0, limit)
      .map(({ sessionId, tenantId, questionId }) => ({ sessionId, tenantId, questionId }));
  }

  async refuseQuestionFollowUp(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    event: AppendEventInput
  ): Promise<boolean> {
    return this.core.lock(sessionId, async () => {
      const session = this.require(scope, sessionId);
      const question = this.core.questions.get(`${sessionId}|${questionId}`);
      if (
        !question ||
        question.tenantId !== scope.tenantId ||
        question.status !== 'answered' ||
        !question.followUpRequested ||
        !question.answerEffectsPending ||
        question.followUpInputId !== null
      )
        return false;
      const log = this.core.events.get(sessionId) ?? [];
      this.core.events.set(sessionId, log);
      if (
        !log.some(
          (row) =>
            row.source.kind === event.source.kind && row.source.eventId === event.source.eventId
        )
      )
        log.push({
          ...event,
          sessionId,
          seq: session.nextEventSeq++,
          schemaVersion: 1,
          itemId: event.itemId ?? null,
          itemRevision: event.itemRevision ?? null,
          audience: event.audience ?? 'members'
        });
      question.followUpRequested = false;
      question.answerEffectsPending = false;
      question.answerRecoveryAfter = null;
      return true;
    });
  }

  async markQuestionEffects(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    complete: boolean,
    retryAfter: Date | null
  ): Promise<void> {
    await this.core.lock(sessionId, async () => {
      const row = this.core.questions.get(`${sessionId}|${questionId}`);
      if (
        !row ||
        row.tenantId !== scope.tenantId ||
        row.status !== 'answered' ||
        !row.answerEffectsPending
      )
        return;
      row.answerEffectsPending = !complete;
      row.answerRecoveryAfter = retryAfter;
    });
  }

  private toItemView(row: MemoryItemRow): SessionItemView {
    return {
      itemId: row.itemId ?? null,
      sessionId: row.sessionId,
      kind: row.kind,
      parentItemId: row.parentItemId,
      revision: row.revision,
      throughCursor: String(row.throughSeq),
      audience: row.audience,
      payload: row.payload
    };
  }

  private require(scope: SessionTenantScope, sessionId: string): SessionRecord {
    const record = this.core.sessions.get(sessionId);
    if (!record || record.tenantId !== scope.tenantId) {
      throw new SessionError('session_not_found', `session ${sessionId} not found`);
    }
    return record;
  }

  private toEventRow(row: MemoryEventRow): SessionEventRow {
    return {
      sessionId: row.sessionId,
      seq: row.seq,
      eventId: row.eventId,
      schemaVersion: row.schemaVersion,
      source: row.source,
      actor: row.actor,
      cause: row.cause,
      itemId: row.itemId ?? null,
      itemRevision: row.itemRevision ?? null,
      audience: row.audience ?? 'members',
      type: row.type,
      payload: row.payload,
      occurredAt: row.occurredAt
    };
  }
}
