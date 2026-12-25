import { visibleSessionTitle } from './title.js';
import {
  StorageEngineError,
  defineTable,
  ownsExecution,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import { sessionImportOriginSchema, type SessionItemView } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { attentionSessionsSql } from './attention.js';
import { activeHumanMemberSql, ordinarySessionSql } from './catalog-listing-sqlite.js';
import { decodeBase64UrlBytes, encodeBase64UrlBytes, utf8Codec } from './codec.js';
import { prepareConversationEvent } from './conversation-events.js';
import {
  SessionError,
  effectiveRole,
  roleAllows,
  sameForkOrigin,
  type PrincipalType,
  type RunBindingInput,
  type SessionAliasRecord,
  type SessionAliasSourceKind,
  type SessionLifecycle,
  type SessionMemberRole,
  type SessionMembershipRecord,
  type SessionRecord
} from './domain.js';
import type {
  CreateGoalInput,
  SessionGoalRecord,
  SessionGoalStore,
  UpdateGoalPatch
} from './goal-continuation.js';
import { assertCurrentAliasKind, readHistoricalContext } from './historical-context.js';
import { sessionItemEvidence, type SessionItemEvidence } from './item-evidence.js';
import { membershipEvent } from './membership-events.js';
import { requireDefaultSessionsHash, requireDefaultSessionsKeyOrder } from './platform-hash.js';
import type {
  AddMemberOutcome,
  AppendEventInput,
  AppendedEvent,
  BindRunOutcome,
  CreateSessionInput,
  EnsureSessionByAliasInput,
  LifecycleOutcome,
  MembershipChangeAudit,
  RenameOutcome,
  SessionEventRow,
  SessionScope,
  SessionStore,
  SessionTenantScope,
  StopEpochOutcome
} from './ports.js';
import {
  ProcessAppendGuard,
  assertProcessReplay,
  prepareProcessEvent
} from './process-event-integrity.js';
import {
  ITEM_PROJECTION_KIND,
  foldProjectedItem,
  type FoldOutcome,
  type ItemFoldInput,
  type ItemProjectionSnapshot,
  type SessionProjectionStore
} from './projection.js';
import type { ConversationRecovery } from './recovery/model.js';

/** What a host's project catalog decides for the session store. */
export interface SessionProjectGate {
  /**
   * Whether `actor` is an active account of the tenant. Null refuses; the
   * returned commit decides again inside the session transaction.
   */
  owner(actor: { tenantId: string; userId: string }): Promise<SessionProjectCommit | null>;
  /**
   * Whether a session joins the requested project. Null refuses; the
   * returned commit records the link inside the session transaction and
   * resolves false when the decision no longer holds.
   */
  admit(input: SessionProjectAdmission): Promise<SessionProjectCommit | null>;
}

export interface SessionProjectAdmission {
  tenantId: string;
  userId: string | null;
  sessionId: string;
  requestedProjectId?: string;
  newSession: boolean;
}

export type SessionProjectCommit = (tx: StorageTransaction) => Promise<boolean>;

type Row = Record<string, EngineValue>;

const num = (value: EngineValue | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);
const text = (value: EngineValue | undefined): string => String(value ?? '');
const bool = (value: EngineValue | undefined): boolean => Number(value ?? 0) === 1;
const time = (value: EngineValue | undefined): Date => new Date(String(value));
const json = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined || value === '' ? null : JSON.parse(String(value));
const marks = (values: readonly unknown[]): string => values.map(() => '?').join(',');

const SESSION_COLUMNS = [
  'id',
  'tenant_id',
  'workspace_id',
  'owner_type',
  'owner_id',
  'lifecycle',
  'title',
  'title_source',
  'revision',
  'control_revision',
  'policy_revision',
  'stop_epoch',
  'dispatch_paused',
  'main_run_id',
  'fork_origin',
  'import_origin',
  'authoring_agent_id',
  'authoring_draft_version',
  'next_input_seq',
  'next_event_seq',
  'created_at',
  'updated_at'
];
const sessionColumns = (alias?: string): string =>
  SESSION_COLUMNS.map((column) => (alias ? `${alias}.${column}` : column)).join(',');
const MEMBERSHIP_COLUMNS = `id,session_id,tenant_id,principal_type,principal_id,role,history_grant,
  history_from_input_seq,status,policy_revision,created_at,updated_at`;
const EVENT_COLUMNS = `session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,
  actor_type,actor_id,cause,type,item_id,item_revision,audience,payload,occurred_at`;
const ITEM_COLUMNS =
  'id,session_id,tenant_id,kind,parent_item_id,audience,revision,through_seq,payload,updated_at';
const GOAL_COLUMNS = `id,session_id,tenant_id,revision,objective,status,next_wake,stop_epoch,quota,
  continuation_policy,"authorization",completion,attention,created_at,updated_at`;

function mapSession(row: Row, recovery?: ConversationRecovery | null): SessionRecord {
  const origin = json(row['fork_origin']) as SessionRecord['forkOrigin'];
  return {
    id: text(row['id']),
    ...(row['authoring_agent_id']
      ? {
          agentDraftTarget: {
            agentId: text(row['authoring_agent_id']),
            version: num(row['authoring_draft_version'])
          }
        }
      : {}),
    importOrigin: row['import_origin']
      ? sessionImportOriginSchema.parse(json(row['import_origin']))
      : null,
    conversationRecovery: recovery ?? { version: 1, ranges: [] },
    forkOrigin: origin ? { ...origin, context: readHistoricalContext(origin.context) } : null,
    tenantId: text(row['tenant_id']),
    workspaceId: text(row['workspace_id']),
    ownerType: text(row['owner_type']) as PrincipalType,
    ownerId: text(row['owner_id']),
    lifecycle: text(row['lifecycle']) as SessionLifecycle,
    title: text(row['title']),
    titleSource:
      row['title_source'] === null || row['title_source'] === undefined
        ? null
        : (text(row['title_source']) as NonNullable<SessionRecord['titleSource']>),
    revision: num(row['revision']),
    controlRevision: num(row['control_revision']),
    policyRevision: num(row['policy_revision']),
    stopEpoch: num(row['stop_epoch']),
    dispatchPaused: bool(row['dispatch_paused']),
    mainRunId: (row['main_run_id'] as string | null) ?? null,
    nextInputSeq: num(row['next_input_seq']),
    nextEventSeq: num(row['next_event_seq']),
    createdAt: time(row['created_at']),
    updatedAt: time(row['updated_at'])
  };
}

function mapMembership(row: Row): SessionMembershipRecord {
  return {
    id: text(row['id']),
    sessionId: text(row['session_id']),
    tenantId: text(row['tenant_id']),
    principalType: text(row['principal_type']) as PrincipalType,
    principalId: text(row['principal_id']),
    role: text(row['role']) as SessionMemberRole,
    historyGrant: bool(row['history_grant']),
    historyFromInputSeq:
      row['history_from_input_seq'] === null ? null : num(row['history_from_input_seq']),
    status: text(row['status']) as SessionMembershipRecord['status'],
    policyRevision: num(row['policy_revision']),
    createdAt: time(row['created_at']),
    updatedAt: time(row['updated_at'])
  };
}

export function mapEventRow(row: Row): SessionEventRow {
  return {
    sessionId: text(row['session_id']),
    seq: num(row['seq']),
    eventId: text(row['event_id']),
    schemaVersion: num(row['schema_version']),
    source: {
      kind: text(row['source_kind']),
      id: text(row['source_id']),
      eventId: text(row['source_event_id'])
    },
    actor: { type: text(row['actor_type']) as PrincipalType, id: text(row['actor_id']) },
    cause: json(row['cause']) ?? undefined,
    itemId: (row['item_id'] as string | null) ?? null,
    itemRevision: row['item_revision'] === null ? null : num(row['item_revision']),
    audience: text(row['audience']) as 'members' | 'editors' | 'owner',
    type: text(row['type']),
    payload: json(row['payload']),
    occurredAt: time(row['occurred_at'])
  };
}

function mapItemRow(row: Row, payload?: unknown): SessionItemView {
  return {
    itemId: text(row['id']),
    sessionId: text(row['session_id']),
    kind: text(row['kind']) as SessionItemView['kind'],
    parentItemId: (row['parent_item_id'] as string | null) ?? null,
    revision: num(row['revision']),
    throughCursor: String(num(row['through_seq'])),
    audience: text(row['audience']) as SessionItemView['audience'],
    payload: payload !== undefined ? payload : (json(row['payload']) ?? null)
  };
}

function mapGoalRow(row: Row): SessionGoalRecord {
  return {
    id: text(row['id']),
    sessionId: text(row['session_id']),
    tenantId: text(row['tenant_id']),
    revision: num(row['revision']),
    objective: text(row['objective']),
    status: text(row['status']) as SessionGoalRecord['status'],
    nextWake: row['next_wake'] === null ? null : time(row['next_wake']),
    stopEpoch: num(row['stop_epoch']),
    quota: (json(row['quota']) as SessionGoalRecord['quota']) ?? null,
    continuationPolicy:
      (json(row['continuation_policy']) as SessionGoalRecord['continuationPolicy']) ?? null,
    authorization: (json(row['authorization']) as SessionGoalRecord['authorization']) ?? null,
    completion: (json(row['completion']) as SessionGoalRecord['completion']) ?? null,
    attention: (json(row['attention']) as SessionGoalRecord['attention']) ?? null,
    createdAt: time(row['created_at']),
    updatedAt: time(row['updated_at'])
  };
}

// Key order comes from the sessions key-order port, so persisted fingerprints reproduce.
const stable = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    requireDefaultSessionsKeyOrder().compare(a, b)
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`).join(',')}}`;
};

const encodeCursor = (at: Date, id: string): string =>
  encodeBase64UrlBytes(utf8Codec().encode(`${at.toISOString()}|${id}`));

function decodeCursor(cursor: string): [string, string] {
  const bytes = decodeBase64UrlBytes(cursor);
  if (bytes === null) throw new SessionError('cursor_invalid', 'invalid session list cursor');
  const decoded = utf8Codec().decode(bytes);
  const separator = decoded.lastIndexOf('|');
  if (separator < 0) throw new SessionError('cursor_invalid', 'invalid session list cursor');
  return [decoded.slice(0, separator), decoded.slice(separator + 1)];
}

function isUniqueViolation(error: unknown): boolean {
  const failure = error as { code?: unknown; message?: unknown } | null;
  return (
    failure?.code === '23505' ||
    (typeof failure?.message === 'string' && failure.message.includes('UNIQUE constraint failed'))
  );
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * Excludes items inside a recovered range, as `itemInRecovery` does: by the
 * item's first event, by its explicit input or answering turn, or by its
 * source turn when it has neither.
 */
function recoveryFilter(recovery: ConversationRecovery | null): {
  sql: string;
  params: EngineValue[];
} {
  const clauses: string[] = [];
  const params: EngineValue[] = [];
  for (const range of recovery?.ranges ?? []) {
    const { afterEventSeq, throughEventSeq, fromInputSeq, throughInputSeq } =
      range as unknown as Record<string, unknown>;
    if (finite(afterEventSeq) && finite(throughEventSeq)) {
      clauses.push(
        `(COALESCE(first_seq, through_seq) IS NOT NULL
          AND COALESCE(first_seq, through_seq) > ? AND COALESCE(first_seq, through_seq) <= ?)`
      );
      params.push(afterEventSeq, throughEventSeq);
    }
    if (finite(fromInputSeq) && finite(throughInputSeq)) {
      clauses.push(
        '(input_seq IS NOT NULL AND input_seq >= ? AND input_seq <= ?)',
        '(answering_input_seq IS NOT NULL AND answering_input_seq >= ? AND answering_input_seq <= ?)',
        `(input_seq IS NULL AND answering_input_seq IS NULL
          AND source_input_seq IS NOT NULL AND source_input_seq >= ? AND source_input_seq <= ?)`
      );
      params.push(
        fromInputSeq,
        throughInputSeq,
        fromInputSeq,
        throughInputSeq,
        fromInputSeq,
        throughInputSeq
      );
    }
  }
  // Every clause is false, never unknown, for a missing value.
  return clauses.length
    ? { sql: ` AND NOT (${clauses.join(' OR ')})`, params }
    : { sql: '', params: [] };
}

/**
 * The unified Session store over any storage engine. `agent_runs` belongs to
 * the run ledger; binding only claims an existing run row.
 *
 * A writer of a session row first writes it (`UPDATE sessions SET
 * revision=revision`), which holds it against every other writer until the
 * transaction ends, those of the previous release included. Writers that the
 * SQLite session adapters also serialize on `session:<tenant>:<id>` take
 * that key too.
 */
export class SqlSessionStore implements SessionStore, SessionProjectionStore, SessionGoalStore {
  private readonly tables = new Set<string>();

  constructor(
    private readonly engine: StorageEngine,
    private readonly projects?: SessionProjectGate
  ) {}

  private lockKey(tenantId: string, sessionId: string): string {
    return `session:${tenantId}:${sessionId}`;
  }

  private coordinated<T>(tenantId: string, sessionId: string, work: () => Promise<T>): Promise<T> {
    return this.engine.coordinate(this.lockKey(tenantId, sessionId), work);
  }

  private async hasTable(name: string): Promise<boolean> {
    if (this.tables.has(name)) return true;
    const present = (await this.engine.describe(name)).length > 0;
    if (present) this.tables.add(name);
    return present;
  }

  /** Holds the session row for the rest of the transaction and reads it. */
  private async lockSession(
    tx: StorageTransaction,
    tenantId: string,
    sessionId: string
  ): Promise<Row | undefined> {
    return (
      await tx.query(
        `UPDATE sessions SET revision=revision WHERE id=? AND tenant_id=? RETURNING ${sessionColumns()}`,
        [sessionId, tenantId]
      )
    ).rows[0];
  }

  private async readSession(
    tx: StorageTransaction,
    tenantId: string,
    sessionId: string
  ): Promise<Row | undefined> {
    return (
      await tx.query(`SELECT ${sessionColumns()} FROM sessions WHERE id=? AND tenant_id=?`, [
        sessionId,
        tenantId
      ])
    ).rows[0];
  }

  private async insertEvent(
    tx: StorageTransaction,
    sessionId: string,
    seq: number,
    event: AppendEventInput
  ): Promise<void> {
    await tx.query(
      `INSERT INTO session_events (${EVENT_COLUMNS}) VALUES (?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        sessionId,
        seq,
        event.eventId,
        event.source.kind,
        event.source.id,
        event.source.eventId,
        event.actor.type,
        event.actor.id,
        event.cause === undefined ? null : JSON.stringify(event.cause),
        event.type,
        event.itemId ?? null,
        event.itemRevision ?? null,
        event.audience ?? 'members',
        JSON.stringify(event.payload ?? null),
        event.occurredAt.toISOString()
      ]
    );
  }

  /** Appends events not yet stored at the session's next sequence; the caller holds the session row. */
  private async appendNewEvents(
    tx: StorageTransaction,
    tenantId: string,
    sessionId: string,
    events: readonly AppendEventInput[]
  ): Promise<void> {
    for (const event of events) {
      const stored = await tx.query(
        'SELECT 1 FROM session_events WHERE session_id=? AND source_kind=? AND source_event_id=?',
        [sessionId, event.source.kind, event.source.eventId]
      );
      if (stored.rows[0]) continue;
      const allocated = (
        await tx.query(
          `UPDATE sessions SET next_event_seq=next_event_seq+1, updated_at=?
           WHERE id=? AND tenant_id=? RETURNING next_event_seq-1 AS seq`,
          [await tx.now(), sessionId, tenantId]
        )
      ).rows[0];
      if (!allocated) throw new SessionError('session_not_found', `session ${sessionId} not found`);
      await this.insertEvent(tx, sessionId, num(allocated['seq']), event);
    }
  }

  private async consumeDraft(
    tx: StorageTransaction,
    tenantId: string,
    actorId: string | undefined,
    token: string,
    now: Date
  ): Promise<boolean> {
    if (!actorId) return false;
    const consumed = await tx.query(
      `UPDATE session_drafts SET consumed_at=?
       WHERE tenant_id=? AND actor_id=? AND submission_token=? AND consumed_at IS NULL AND expires_at>?`,
      [now.toISOString(), tenantId, actorId, token, now.toISOString()]
    );
    return consumed.changes === 1;
  }

  // ---- Identity ------------------------------------------------------------------

  async getDraftId(
    scope: SessionTenantScope,
    actorId: string,
    token: string
  ): Promise<string | null> {
    const row = (
      await this.engine.query(
        'SELECT id FROM session_drafts WHERE tenant_id=? AND actor_id=? AND submission_token=?',
        [scope.tenantId, actorId, token]
      )
    ).rows[0];
    return row ? text(row['id']) : null;
  }

  async createFork(
    input: CreateSessionInput & {
      origin: NonNullable<SessionRecord['forkOrigin']>;
      expectedPolicyRevision: number;
      creationToken?: string;
    }
  ): Promise<{ session: SessionRecord; replayed: boolean }> {
    if (input.sessionId === input.origin.sourceSessionId)
      throw new SessionError('fork_identity_conflict', '分支必须使用新的会话身份。');
    return this.engine.transact(async (tx) => {
      await tx.lock(`session-fork/${input.sessionId}`);
      const existing = (
        await tx.query(`SELECT ${sessionColumns()} FROM sessions WHERE id=?`, [input.sessionId])
      ).rows[0];
      if (existing) {
        const origin = json(existing['fork_origin']) as SessionRecord['forkOrigin'];
        if (
          text(existing['tenant_id']) !== input.tenantId ||
          text(existing['owner_type']) !== input.ownerType ||
          text(existing['owner_id']) !== input.ownerId ||
          !origin ||
          !sameForkOrigin(origin, input.origin)
        )
          throw new SessionError('fork_identity_conflict', '分支凭据已用于其他内容。');
        return { session: mapSession(existing), replayed: true };
      }
      // The source lineage fact takes the source's next sequence.
      const source = await this.lockSession(tx, input.tenantId, input.origin.sourceSessionId);
      const member = source
        ? (
            await tx.query(
              `SELECT 1 FROM session_memberships WHERE session_id=? AND tenant_id=?
               AND principal_type=? AND principal_id=? AND status='active'`,
              [input.origin.sourceSessionId, input.tenantId, input.ownerType, input.ownerId]
            )
          ).rows[0]
        : undefined;
      if (
        !source ||
        text(source['lifecycle']) === 'tombstoned' ||
        !member ||
        num(source['policy_revision']) !== input.expectedPolicyRevision
      )
        throw new SessionError('permission_denied', '分支来源授权已变化。');
      if (input.origin.throughSeq > Math.max(0, num(source['next_event_seq']) - 1))
        throw new SessionError('invalid_request', '分支边界尚未存在。');
      if (
        input.creationToken &&
        !(await this.consumeDraft(
          tx,
          input.tenantId,
          input.ownerId,
          input.creationToken,
          input.now
        ))
      )
        throw new SessionError('draft_expired', '分支创建凭据已失效。');
      const stamp = await tx.now();
      const at = input.now.toISOString();
      await tx.query(
        `INSERT INTO sessions
         (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,fork_origin,next_event_seq,created_at,updated_at)
         VALUES (?,?,?,?,?,'open',?,?,1,?,?)`,
        [
          input.sessionId,
          input.tenantId,
          input.workspaceId,
          input.ownerType,
          input.ownerId,
          input.title,
          JSON.stringify(input.origin),
          at,
          stamp
        ]
      );
      await tx.query(
        `INSERT INTO session_memberships
         (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,policy_revision,created_at,updated_at)
         VALUES (?,?,?,?,?,'owner',?,'active',0,?,?)`,
        [newEntityId(), input.sessionId, input.tenantId, input.ownerType, input.ownerId, 1, at, at]
      );
      const sourceId = text(source['id']);
      await this.insertEvent(tx, sourceId, num(source['next_event_seq']), {
        eventId: `fork:${input.sessionId}:of-source`,
        source: { kind: 'session', id: sourceId, eventId: `fork:${input.sessionId}:of-source` },
        actor: { type: input.ownerType, id: input.ownerId },
        type: 'session.forked',
        audience: 'owner',
        itemId: null,
        payload: { forkSessionId: input.sessionId, throughSeq: input.origin.throughSeq },
        occurredAt: input.now
      });
      await this.insertEvent(tx, input.sessionId, 0, {
        eventId: `fork:${input.sessionId}:created`,
        source: {
          kind: 'session',
          id: input.sessionId,
          eventId: `fork:${input.sessionId}:created`
        },
        actor: { type: input.ownerType, id: input.ownerId },
        type: 'fork.created',
        audience: 'members',
        itemId: `fork:${input.sessionId}`,
        payload: {
          sourceSessionId: sourceId,
          throughSeq: input.origin.throughSeq,
          contextRef: input.origin.contextRef,
          sourceInputSeq: 1,
          summary: '已建立分支，未复制队列、审批或正在运行的任务。'
        },
        occurredAt: input.now
      });
      await tx.query(
        'UPDATE sessions SET next_event_seq=next_event_seq+1,updated_at=? WHERE id=?',
        [stamp, sourceId]
      );
      const created = await this.readSession(tx, input.tenantId, input.sessionId);
      return { session: mapSession(created!), replayed: false };
    });
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const imported = input.importOrigin
      ? sessionImportOriginSchema.parse(input.importOrigin)
      : null;
    if (imported && (imported.sourceSessionId === input.sessionId || input.ownerType !== 'human'))
      throw new Error('session_import_identity_conflict');
    for (const alias of input.aliases ?? []) assertCurrentAliasKind(alias.sourceKind);
    const management = input.management;
    if (management && (input.ownerType !== 'human' || !this.projects))
      throw new Error('session_management_identity_denied');
    // A host catalog decides outside the transaction what it cannot decide inside it.
    const owner = management
      ? await this.projects!.owner({ tenantId: input.tenantId, userId: input.ownerId })
      : undefined;
    const admission = management
      ? await this.projects!.admit({
          tenantId: input.tenantId,
          userId: input.ownerId,
          sessionId: input.sessionId,
          newSession: true,
          ...(management.projectId ? { requestedProjectId: management.projectId } : {})
        })
      : undefined;
    const create = () =>
      this.engine.transact(async (tx) => {
        if (imported) {
          await tx.lock(`session-import/${input.sessionId}`);
          const existing = (
            await tx.query(`SELECT ${sessionColumns()} FROM sessions WHERE id=?`, [input.sessionId])
          ).rows[0];
          if (existing) {
            if (
              text(existing['tenant_id']) !== input.tenantId ||
              text(existing['owner_type']) !== 'human' ||
              text(existing['owner_id']) !== input.ownerId ||
              text(existing['lifecycle']) === 'tombstoned' ||
              !existing['import_origin'] ||
              JSON.stringify(sessionImportOriginSchema.parse(json(existing['import_origin']))) !==
                JSON.stringify(imported)
            )
              throw new Error('session_import_identity_conflict');
            return mapSession(existing);
          }
        }
        let managementDigest: string | undefined;
        if (management) {
          if (!owner || !(await owner(tx))) throw new Error('session_management_identity_denied');
          managementDigest = requireDefaultSessionsHash().sha256Hex(
            JSON.stringify([
              input.title,
              input.workspaceId,
              management.projectId ?? null,
              ...(management.agentDraftTarget
                ? [management.agentDraftTarget.agentId, management.agentDraftTarget.version]
                : [])
            ])
          );
          await tx.lock(
            `session-management/${JSON.stringify([input.tenantId, input.ownerId, management.commandKey])}`
          );
          const prior = (
            await tx.query(
              'SELECT digest,session_id FROM session_management_creations WHERE tenant_id=? AND owner_user_id=? AND command_key=?',
              [input.tenantId, input.ownerId, management.commandKey]
            )
          ).rows[0];
          if (prior) {
            if (prior['digest'] !== managementDigest) throw new Error('session_creation_conflict');
            const current = (
              await tx.query(
                `SELECT ${sessionColumns()} FROM sessions
                 WHERE id=? AND tenant_id=? AND owner_id=? AND lifecycle<>'tombstoned'`,
                [text(prior['session_id']), input.tenantId, input.ownerId]
              )
            ).rows[0];
            if (!current) throw new Error('session_not_accessible');
            return mapSession(current);
          }
        }
        const at = input.now.toISOString();
        const inserted = (
          await tx.query(
            `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,title_source,
               external_history,created_at,updated_at)
             VALUES (?,?,?,?,?,'open',?,?,?,?,?)
             ON CONFLICT(id) DO NOTHING RETURNING id`,
            [
              input.sessionId,
              input.tenantId,
              input.workspaceId,
              input.ownerType,
              input.ownerId,
              input.title,
              input.titleSource ?? null,
              management?.externalHistory ? 1 : 0,
              at,
              await tx.now()
            ]
          )
        ).rows[0];
        if (imported) {
          if (!inserted) throw new Error('session_import_identity_conflict');
          await tx.query('UPDATE sessions SET import_origin=? WHERE id=?', [
            JSON.stringify(imported),
            input.sessionId
          ]);
        }
        for (const alias of input.aliases ?? [])
          await tx.query(
            `INSERT INTO session_aliases (tenant_id,source_kind,source_id,session_id,created_at)
             VALUES (?,?,?,?,?) ON CONFLICT(tenant_id,source_kind,source_id) DO NOTHING`,
            [input.tenantId, alias.sourceKind, alias.sourceId, input.sessionId, at]
          );
        if (inserted) {
          if (management) {
            const target = management.agentDraftTarget;
            if (target) {
              try {
                await tx.guard([
                  {
                    sql: 'SELECT agent_id FROM agent_drafts WHERE agent_id=? AND tenant_id=? AND version=?',
                    params: [target.agentId, input.tenantId, target.version],
                    expectRows: 1
                  }
                ]);
              } catch (error) {
                if (error instanceof StorageEngineError)
                  throw new Error('agent_draft_changed', { cause: error });
                throw error;
              }
              await tx.query(
                'UPDATE sessions SET authoring_agent_id=?,authoring_draft_version=? WHERE id=?',
                [target.agentId, target.version, input.sessionId]
              );
            }
            if (!admission || !(await admission(tx))) throw new Error('project_not_accessible');
            await tx.query("UPDATE sessions SET title_source='delegated' WHERE id=?", [
              input.sessionId
            ]);
            await tx.query(
              'INSERT INTO session_management_creations(tenant_id,owner_user_id,command_key,digest,session_id) VALUES(?,?,?,?,?)',
              [
                input.tenantId,
                input.ownerId,
                management.commandKey,
                managementDigest!,
                input.sessionId
              ]
            );
          }
          await tx.query(
            `INSERT INTO session_memberships
             (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,policy_revision,created_at,updated_at)
             VALUES (?,?,?,?,?,'owner',?,'active',0,?,?)
             ON CONFLICT(session_id,principal_type,principal_id) DO NOTHING`,
            [
              newEntityId(),
              input.sessionId,
              input.tenantId,
              input.ownerType,
              input.ownerId,
              1,
              at,
              at
            ]
          );
        }
        const row = await this.readSession(tx, input.tenantId, input.sessionId);
        if (!row) throw new SessionError('session_not_found', 'session disappeared after insert');
        return mapSession(row);
      });
    return management ? create() : this.coordinated(input.tenantId, input.sessionId, create);
  }

  async ensureSessionByAlias(
    input: EnsureSessionByAliasInput
  ): Promise<{ session: SessionRecord; created: boolean }> {
    assertCurrentAliasKind(input.sourceKind);
    const sessionId = newEntityId();
    let admission: SessionProjectCommit | null | undefined;
    if (input.projectId) {
      admission = this.projects
        ? await this.projects.admit({
            tenantId: input.tenantId,
            userId: input.ownerType === 'human' ? input.ownerId : null,
            sessionId,
            newSession: true,
            requestedProjectId: input.projectId
          })
        : null;
    }
    return this.engine.transact(async (tx) => {
      // Two deliveries for one channel conversation must not each create a session.
      await tx.lock(`session-alias/${input.tenantId}:${input.sourceKind}/${input.sourceId}`);
      const found = (
        await tx.query(
          'SELECT session_id FROM session_aliases WHERE tenant_id=? AND source_kind=? AND source_id=?',
          [input.tenantId, input.sourceKind, input.sourceId]
        )
      ).rows[0];
      if (found) {
        const session = await this.readSession(tx, input.tenantId, text(found['session_id']));
        // An alias without its session is corruption, not a create signal.
        if (!session)
          throw new SessionError('session_not_found', 'alias points at a missing session');
        return { session: mapSession(session), created: false };
      }
      const at = input.now.toISOString();
      await tx.query(
        `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,created_at,updated_at)
         VALUES (?,?,?,?,?,'open',?,?,?)`,
        [
          sessionId,
          input.tenantId,
          input.workspaceId,
          input.ownerType,
          input.ownerId,
          input.title,
          at,
          await tx.now()
        ]
      );
      await tx.query(
        'INSERT INTO session_aliases (tenant_id,source_kind,source_id,session_id,created_at) VALUES (?,?,?,?,?)',
        [input.tenantId, input.sourceKind, input.sourceId, sessionId, at]
      );
      await tx.query(
        `INSERT INTO session_memberships
         (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,policy_revision,created_at,updated_at)
         VALUES (?,?,?,?,?,'owner',?,'active',0,?,?)`,
        [newEntityId(), sessionId, input.tenantId, input.ownerType, input.ownerId, 1, at, at]
      );
      if (admission !== undefined && (!admission || !(await admission(tx))))
        throw new Error('project_not_accessible');
      const created = await this.readSession(tx, input.tenantId, sessionId);
      return { session: mapSession(created!), created: true };
    });
  }

  async getSession(scope: SessionTenantScope, sessionId: string): Promise<SessionRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${sessionColumns()} FROM sessions WHERE id=? AND tenant_id=?`,
        [sessionId, scope.tenantId]
      )
    ).rows[0];
    if (!row) return null;
    return mapSession(row, await this.conversationRecovery(sessionId));
  }

  async getSessionAudience(scope: SessionTenantScope, sessionId: string) {
    const { rows } = await this.engine.query(
      `SELECT s.lifecycle,s.owner_type,s.owner_id,m.principal_type,m.principal_id
       FROM sessions s LEFT JOIN session_memberships m
         ON m.session_id=s.id AND m.tenant_id=s.tenant_id AND m.status='active'
       WHERE s.id=? AND s.tenant_id=?`,
      [sessionId, scope.tenantId],
      'session.memoryScope'
    );
    const session = rows[0];
    if (!session) return null;
    return {
      lifecycle: text(session['lifecycle']) as SessionLifecycle,
      ownerType: text(session['owner_type']) as PrincipalType,
      ownerId: text(session['owner_id']),
      activeMembers: rows
        .filter((row) => row['principal_id'] != null)
        .map((row) => ({
          principalType: text(row['principal_type']) as PrincipalType,
          principalId: text(row['principal_id'])
        }))
    };
  }

  private async conversationRecovery(sessionId: string): Promise<ConversationRecovery | null> {
    const restored = (
      await this.engine.query(
        `SELECT payload FROM session_events WHERE session_id=? AND type='session.conversation_restored'
         ORDER BY seq DESC LIMIT 1`,
        [sessionId]
      )
    ).rows[0];
    const payload = restored ? (json(restored['payload']) as { recovery?: unknown } | null) : null;
    return (payload?.recovery as ConversationRecovery | undefined) ?? null;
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
    const result = await this.engine.query(
      `SELECT id,title,lifecycle,fork_origin,updated_at FROM sessions
       WHERE tenant_id=? AND fork_source_session_id=?
       ORDER BY updated_at DESC LIMIT ?`,
      [scope.tenantId, sessionId, limit]
    );
    return result.rows.map((row) => ({
      sessionId: text(row['id']),
      title: text(row['title']),
      lifecycle: text(row['lifecycle']),
      throughSeq: num(
        (json(row['fork_origin']) as { throughSeq?: number } | null)?.throughSeq ?? 0
      ),
      updatedAt: time(row['updated_at'])
    }));
  }

  async resolveAlias(
    tenantId: string,
    sourceKind: SessionAliasSourceKind,
    sourceId: string
  ): Promise<SessionAliasRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT tenant_id,source_kind,source_id,session_id,created_at FROM session_aliases
         WHERE tenant_id=? AND source_kind=? AND source_id=?`,
        [tenantId, sourceKind, sourceId]
      )
    ).rows[0];
    return row
      ? {
          tenantId: text(row['tenant_id']),
          sourceKind: text(row['source_kind']) as SessionAliasSourceKind,
          sourceId: text(row['source_id']),
          sessionId: text(row['session_id']),
          createdAt: time(row['created_at'])
        }
      : null;
  }

  async listSessions(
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
  ): Promise<{ sessions: SessionRecord[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    const subjects = options?.subjects ?? [{ tenantId: scope.tenantId, userId: principalId }];
    if (subjects.length === 0) return { sessions: [], nextCursor: null };
    // Data-only hosts have no run ledger; nothing runs there.
    const runLedger =
      options?.runningOnly || options?.attentionOnly ? await this.hasTable('agent_runs') : false;
    if (options?.runningOnly && !runLedger) return { sessions: [], nextCursor: null };
    const member = `${activeHumanMemberSql} AND (${subjects.map(() => '(m.tenant_id=? AND m.principal_id=?)').join(' OR ')})`;
    const subjectValues = subjects.flatMap((subject) => [subject.tenantId, subject.userId]);
    const params: EngineValue[] = [...subjectValues, scope.workspaceId, ...subjectValues];
    let filters = '';
    if (options?.historyOnly && (await this.hasTable('resident_agents')))
      // The resident home conversation is the KeeBot entity surface (/kee),
      // never a thread row of the history list, whatever it contains.
      filters += ` AND NOT EXISTS
        (SELECT 1 FROM resident_agents r WHERE r.home_session_id=s.id AND r.tenant_id=s.tenant_id)`;
    if (options?.runningOnly)
      filters += ` AND s.lifecycle='open' AND EXISTS (SELECT 1 FROM agent_runs r
        WHERE r.session_id=s.id AND r.tenant_id=s.tenant_id AND r.run_role IN ('root','continuation')
          AND r.parent_run_id IS NULL AND r.status='running')`;
    if (options?.cursor) {
      const [at, id] = decodeCursor(options.cursor);
      const stamp = new Date(at);
      if (Number.isNaN(stamp.getTime()))
        throw new SessionError('cursor_invalid', 'invalid session list cursor');
      filters += ' AND (s.updated_at < ? OR (s.updated_at = ? AND s.id < ?))';
      params.push(stamp.toISOString(), stamp.toISOString(), id);
    }
    if (options?.attentionOnly) filters += ` AND ${attentionSessionsSql(runLedger)}`;
    if (options?.sessionIds) {
      if (options.sessionIds.length === 0) return { sessions: [], nextCursor: null };
      filters += ` AND s.id IN (${marks(options.sessionIds)})`;
      params.push(...options.sessionIds);
    }
    params.push(limit + 1);
    const result = await this.engine.query(
      `SELECT ${sessionColumns('s')},
         EXISTS(SELECT 1 FROM session_memberships m WHERE ${member}
          AND (m.history_grant OR m.history_from_input_seq=0)) AS full_history
       FROM sessions s WHERE ${ordinarySessionSql}
         AND EXISTS (SELECT 1 FROM session_memberships m WHERE ${member})
         ${filters}
       ORDER BY s.updated_at DESC, s.id DESC LIMIT ?`,
      params
    );
    const rows = result.rows.slice(0, limit);
    const last = rows.at(-1);
    return {
      sessions: rows.map((row) => {
        const session = mapSession(row);
        return {
          ...session,
          title: visibleSessionTitle(
            session.title,
            session.titleSource,
            Number(row['full_history']) === 1 ? 0 : undefined
          )
        };
      }),
      nextCursor:
        result.rows.length > limit && last
          ? encodeCursor(time(last['updated_at']), text(last['id']))
          : null
    };
  }

  async listDebugSessions(
    scope: SessionScope,
    input: { agentId: string; ownerId: string; limit?: number }
  ): Promise<SessionRecord[]> {
    // Only the sealing owner's own debug conversations.
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const result = await this.engine.query(
      `SELECT ${sessionColumns('s')} FROM sessions s
       WHERE s.tenant_id=? AND s.workspace_id=? AND s.lifecycle<>'tombstoned'
         AND EXISTS (SELECT 1 FROM session_inputs i
           WHERE i.session_id=s.id AND i.tenant_id=s.tenant_id AND i.input_seq=1
             AND i.debug_agent_id=? AND i.debug_user_id=?)
       ORDER BY s.updated_at DESC, s.id DESC LIMIT ?`,
      [scope.tenantId, scope.workspaceId, input.agentId, input.ownerId, limit]
    );
    return result.rows.map((row) => mapSession(row));
  }

  async renameSession(
    scope: SessionTenantScope,
    sessionId: string,
    title: string,
    expectedRevision: number,
    _now: Date,
    source: 'manual' | 'requested' | 'auto' | 'delegated' = 'manual'
  ): Promise<RenameOutcome> {
    const result = await this.revisionCas(scope, sessionId, expectedRevision, (stamp) => ({
      sql: 'title=?,title_source=?,revision=revision+1,updated_at=?',
      params: [title, source, stamp]
    }));
    return result.outcome === 'ok'
      ? { outcome: 'renamed', session: result.session }
      : { outcome: 'revision_conflict', session: result.session };
  }

  async setLifecycle(
    scope: SessionTenantScope,
    sessionId: string,
    lifecycle: SessionLifecycle,
    expectedRevision: number,
    _now: Date
  ): Promise<LifecycleOutcome> {
    const result = await this.revisionCas(scope, sessionId, expectedRevision, (stamp) => ({
      sql: 'lifecycle=?,revision=revision+1,updated_at=?',
      params: [lifecycle, stamp]
    }));
    return result.outcome === 'ok'
      ? { outcome: 'updated', session: result.session }
      : { outcome: 'revision_conflict', session: result.session };
  }

  // `sessions.updated_at` is the sync watermark: always the database clock.
  private revisionCas(
    scope: SessionTenantScope,
    sessionId: string,
    expectedRevision: number,
    set: (stamp: string) => { sql: string; params: EngineValue[] }
  ): Promise<
    | { outcome: 'ok'; session: SessionRecord }
    | { outcome: 'revision_conflict'; session: SessionRecord }
  > {
    return this.coordinated(scope.tenantId, sessionId, () =>
      this.engine.transact(async (tx) => {
        const current = await this.lockSession(tx, scope.tenantId, sessionId);
        if (!current) throw new SessionError('session_not_found', `session ${sessionId} not found`);
        if (num(current['revision']) !== expectedRevision)
          return { outcome: 'revision_conflict' as const, session: mapSession(current) };
        const update = set(await tx.now());
        const updated = (
          await tx.query(
            `UPDATE sessions SET ${update.sql} WHERE id=? AND tenant_id=? AND revision=?
             RETURNING ${sessionColumns()}`,
            [...update.params, sessionId, scope.tenantId, expectedRevision]
          )
        ).rows[0]!;
        return { outcome: 'ok' as const, session: mapSession(updated) };
      })
    );
  }

  async bumpStopEpoch(
    scope: SessionTenantScope,
    sessionId: string,
    expectedStopEpoch: number,
    _now: Date,
    dispatchPaused = false
  ): Promise<StopEpochOutcome> {
    return this.coordinated(scope.tenantId, sessionId, () =>
      this.engine.transact(async (tx) => {
        const current = await this.lockSession(tx, scope.tenantId, sessionId);
        if (!current) throw new SessionError('session_not_found', `session ${sessionId} not found`);
        if (num(current['stop_epoch']) !== expectedStopEpoch)
          return { outcome: 'stop_epoch_conflict' as const, session: mapSession(current) };
        const updated = (
          await tx.query(
            `UPDATE sessions SET stop_epoch=stop_epoch+1,control_revision=control_revision+1,
               updated_at=?,dispatch_paused=?
             WHERE id=? AND tenant_id=? AND stop_epoch=? RETURNING ${sessionColumns()}`,
            [await tx.now(), dispatchPaused ? 1 : 0, sessionId, scope.tenantId, expectedStopEpoch]
          )
        ).rows[0]!;
        return { outcome: 'bumped' as const, session: mapSession(updated) };
      })
    );
  }

  // ---- Membership ------------------------------------------------------------------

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
    return this.coordinated(input.tenantId, input.sessionId, () =>
      this.engine.transact(async (tx) => {
        const session = await this.lockSession(tx, input.tenantId, input.sessionId);
        if (!session) throw new SessionError('session_not_found', '会话不存在。');
        if (input.audit) {
          if (text(session['lifecycle']) !== 'open')
            throw new SessionError('session_not_writable', '会话不可写入。');
          await this.assertMembershipActor(tx, input.sessionId, input.tenantId, input.audit);
        }
        const existing = (
          await tx.query(
            `SELECT ${MEMBERSHIP_COLUMNS} FROM session_memberships WHERE session_id=? AND tenant_id=?
             AND principal_type=? AND principal_id=?`,
            [input.sessionId, input.tenantId, input.principalType, input.principalId]
          )
        ).rows[0];
        if (existing && text(existing['status']) !== 'removed')
          return { outcome: 'duplicate' as const, membership: mapMembership(existing) };
        const at = input.now.toISOString();
        const row = (
          await tx.query(
            `INSERT INTO session_memberships
             (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,
              history_from_input_seq,status,policy_revision,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,'active',0,?,?)
             ON CONFLICT(session_id,principal_type,principal_id) DO UPDATE SET
               role=excluded.role, history_grant=excluded.history_grant,
               history_from_input_seq=excluded.history_from_input_seq, status='active',
               policy_revision=session_memberships.policy_revision+1, updated_at=excluded.updated_at
             WHERE session_memberships.status='removed'
             RETURNING ${MEMBERSHIP_COLUMNS}`,
            [
              newEntityId(),
              input.sessionId,
              input.tenantId,
              input.principalType,
              input.principalId,
              input.role,
              input.historyGrant ? 1 : 0,
              input.historyFromInputSeq ?? null,
              at,
              at
            ]
          )
        ).rows[0]!;
        // A membership change is a policy change.
        await tx.query(
          'UPDATE sessions SET policy_revision=policy_revision+1,updated_at=? WHERE id=? AND tenant_id=?',
          [await tx.now(), input.sessionId, input.tenantId]
        );
        const membership = mapMembership(row);
        if (input.audit)
          await this.recordMembershipEvent(tx, membership, 'invited', input.audit, input.now);
        return { outcome: 'added' as const, membership };
      })
    );
  }

  async removeMembership(
    scope: SessionTenantScope,
    sessionId: string,
    principalType: PrincipalType,
    principalId: string,
    now: Date,
    audit?: MembershipChangeAudit
  ): Promise<{ outcome: 'removed' | 'member_not_found' | 'last_owner' }> {
    return this.coordinated(scope.tenantId, sessionId, () =>
      this.engine.transact(async (tx) => {
        await this.lockSession(tx, scope.tenantId, sessionId);
        const row = (
          await tx.query(
            `SELECT ${MEMBERSHIP_COLUMNS} FROM session_memberships
             WHERE session_id=? AND tenant_id=? AND principal_type=? AND principal_id=?`,
            [sessionId, scope.tenantId, principalType, principalId]
          )
        ).rows[0];
        if (!row || text(row['status']) === 'removed')
          return { outcome: 'member_not_found' as const };
        const target = mapMembership(row);
        if (audit)
          await this.assertMembershipActor(tx, sessionId, scope.tenantId, audit, {
            type: principalType,
            id: principalId
          });
        if (target.role === 'owner' && target.status === 'active') {
          const owners = (
            await tx.query(
              `SELECT COUNT(*) AS count FROM session_memberships
               WHERE session_id=? AND tenant_id=? AND role='owner' AND status='active'`,
              [sessionId, scope.tenantId]
            )
          ).rows[0];
          if (num(owners?.['count']) <= 1) return { outcome: 'last_owner' as const };
        }
        await tx.query(
          `UPDATE session_memberships SET status='removed',updated_at=?
           WHERE session_id=? AND tenant_id=? AND principal_type=? AND principal_id=?`,
          [now.toISOString(), sessionId, scope.tenantId, principalType, principalId]
        );
        await tx.query(
          'UPDATE sessions SET policy_revision=policy_revision+1,updated_at=? WHERE id=? AND tenant_id=?',
          [await tx.now(), sessionId, scope.tenantId]
        );
        if (audit) await this.recordMembershipEvent(tx, target, 'removed', audit, now);
        return { outcome: 'removed' as const };
      })
    );
  }

  private async assertMembershipActor(
    tx: StorageTransaction,
    sessionId: string,
    tenantId: string,
    audit: MembershipChangeAudit,
    target?: { type: PrincipalType; id: string }
  ): Promise<void> {
    const result = await tx.query(
      `SELECT role FROM session_memberships WHERE session_id=? AND tenant_id=?
       AND principal_type=? AND principal_id=? AND status='active'`,
      [sessionId, tenantId, audit.actor.type, audit.actor.id]
    );
    const role = result.rows[0]?.['role'] as SessionMemberRole | undefined;
    if (
      !role ||
      !(
        roleAllows(role, 'member.manage') ||
        (audit.self && target?.type === audit.actor.type && target.id === audit.actor.id)
      )
    )
      throw new SessionError('permission_denied', '成员管理权限已失效。');
  }

  private async recordMembershipEvent(
    tx: StorageTransaction,
    member: SessionMembershipRecord,
    kind: 'invited' | 'removed',
    audit: MembershipChangeAudit,
    now: Date
  ): Promise<void> {
    const head = (
      await tx.query(
        `UPDATE sessions SET next_event_seq=next_event_seq+1 WHERE id=? AND tenant_id=?
         RETURNING next_event_seq-1 AS seq, policy_revision`,
        [member.sessionId, member.tenantId]
      )
    ).rows[0];
    if (!head) throw new SessionError('session_not_found', `session ${member.sessionId} not found`);
    const event = membershipEvent(member, kind, num(head['policy_revision']), audit, now);
    await this.insertEvent(tx, member.sessionId, num(head['seq']), {
      eventId: event.eventId,
      source: { kind: 'session', id: member.sessionId, eventId: event.eventId },
      actor: audit.actor,
      type: event.type,
      audience: 'members',
      payload: event.payload,
      occurredAt: now
    });
  }

  async listMemberships(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<SessionMembershipRecord[]> {
    const result = await this.engine.query(
      `SELECT ${MEMBERSHIP_COLUMNS} FROM session_memberships WHERE session_id=? AND tenant_id=?
       ORDER BY created_at ASC`,
      [sessionId, scope.tenantId]
    );
    return result.rows.map(mapMembership);
  }

  // ---- Run binding -------------------------------------------------------------------

  async bindRun(
    scope: SessionTenantScope,
    input: RunBindingInput,
    _now: Date
  ): Promise<BindRunOutcome> {
    if (!(await this.hasTable('agent_runs')))
      throw new SessionError('run_not_bound', `run ${input.runId} not found in tenant`);
    return this.coordinated(scope.tenantId, input.sessionId, () =>
      this.engine.transact(async (tx) => {
        // Lock order: session row, then run row.
        const session = await this.lockSession(tx, scope.tenantId, input.sessionId);
        if (!session)
          throw new SessionError('session_not_found', `session ${input.sessionId} not found`);
        const run = (
          await tx.query(
            `UPDATE agent_runs SET status=status WHERE id=? AND tenant_id=?
             RETURNING session_id, input`,
            [input.runId, scope.tenantId]
          )
        ).rows[0];
        if (!run) throw new SessionError('run_not_bound', `run ${input.runId} not found in tenant`);
        if (run['session_id'] !== null && text(run['session_id']) !== input.sessionId)
          throw new SessionError(
            'run_already_bound',
            `run ${input.runId} already bound to session ${text(run['session_id'])}`
          );
        // A run first bound here carries the context the dispatch fence
        // revalidates: no session inputs authorize it, at the session's
        // current input position. A bound run's context is never rewritten.
        const document = (json(run['input']) ?? {}) as Record<string, unknown>;
        const stamped =
          document['sessionContext'] === undefined || document['sessionContext'] === null
            ? JSON.stringify({
                ...document,
                sessionContext: {
                  sessionId: input.sessionId,
                  policyRevision: num(session['policy_revision']),
                  digest: requireDefaultSessionsHash().sha256Hex(JSON.stringify([])),
                  sourceInputSeq: num(session['next_input_seq']),
                  sections: []
                }
              })
            : null;
        try {
          // Replaying a binding preserves its original execution fence.
          await tx.transact((inner) =>
            inner.query(
              `UPDATE agent_runs
               SET session_id=?, run_role=?, parent_run_id=?, sealed_strategy=?,
                   session_stop_epoch=CASE WHEN session_id IS NULL THEN ? ELSE session_stop_epoch END,
                   input=COALESCE(?, input)
               WHERE id=? AND tenant_id=?`,
              [
                input.sessionId,
                input.runRole,
                input.parentRunId ?? null,
                input.sealedStrategy ?? null,
                input.stopEpoch ?? null,
                stamped,
                input.runId,
                scope.tenantId
              ]
            )
          );
        } catch (error) {
          // One live root per session is the ledger's unique index.
          if (isUniqueViolation(error))
            return { outcome: 'live_root_exists' as const, runId: input.runId };
          throw error;
        }
        await tx.query('UPDATE sessions SET updated_at=? WHERE id=? AND tenant_id=?', [
          await tx.now(),
          input.sessionId,
          scope.tenantId
        ]);
        return { outcome: 'bound' as const, runId: input.runId };
      })
    );
  }

  async setMainRun(
    scope: SessionTenantScope,
    sessionId: string,
    runId: string | null
  ): Promise<void> {
    await this.engine.transact(async (tx) => {
      await tx.query('UPDATE sessions SET main_run_id=?,updated_at=? WHERE id=? AND tenant_id=?', [
        runId,
        await tx.now(),
        sessionId,
        scope.tenantId
      ]);
    });
  }

  // ---- Event stream -------------------------------------------------------------------

  async appendEvents(
    scope: SessionTenantScope,
    sessionId: string,
    events: readonly AppendEventInput[]
  ): Promise<AppendedEvent[]> {
    events = events
      .map(prepareProcessEvent)
      .map((event) => prepareConversationEvent(event, sessionId));
    if (events.length === 0) return [];
    // Read-model refreshes re-append the same facts; a full replay needs no lock.
    const known = await this.engine.query(
      `SELECT ${EVENT_COLUMNS} FROM session_events
       WHERE session_id=? AND source_event_id IN (${marks(events)})
         AND EXISTS (SELECT 1 FROM sessions WHERE id=? AND tenant_id=?)`,
      [sessionId, ...events.map((event) => event.source.eventId), sessionId, scope.tenantId]
    );
    const stored = new Map(
      known.rows.map((row) => [JSON.stringify([row['source_kind'], row['source_event_id']]), row])
    );
    const replayed = events.map((event) =>
      stored.get(JSON.stringify([event.source.kind, event.source.eventId]))
    );
    if (replayed.every((row) => row !== undefined))
      return replayed.map((row, index) => {
        const replay = mapEventRow(row!);
        assertProcessReplay(replay, events[index]!);
        return replay;
      });
    return this.coordinated(scope.tenantId, sessionId, () =>
      this.engine.transact(async (tx) => {
        const head = await this.lockSession(tx, scope.tenantId, sessionId);
        if (!head) throw new SessionError('session_not_found', `session ${sessionId} not found`);
        const appended: AppendedEvent[] = [];
        const processGuard = new ProcessAppendGuard();
        const accepted = new Map<string, AppendedEvent>();
        let nextSeq = num(head['next_event_seq']);
        for (const event of events) {
          const key = JSON.stringify([event.source.kind, event.source.eventId]);
          const inBatch = accepted.get(key);
          if (inBatch) {
            assertProcessReplay(inBatch, event);
            appended.push(inBatch);
            continue;
          }
          const prior = (
            await tx.query(
              `SELECT ${EVENT_COLUMNS} FROM session_events
               WHERE session_id=? AND source_kind=? AND source_event_id=?`,
              [sessionId, event.source.kind, event.source.eventId]
            )
          ).rows[0];
          if (prior) {
            // Repeated delivery replays the stored fact.
            const replay = mapEventRow(prior);
            assertProcessReplay(replay, event);
            accepted.set(key, replay);
            appended.push(replay);
            continue;
          }
          await processGuard.accept(event, async (itemId, version) => {
            const row = (
              await tx.query(
                `SELECT ${EVENT_COLUMNS} FROM session_events WHERE session_id=? AND item_id=?
                 AND type='process.updated' AND process_sourced
                 ${version ? 'AND process_generation=? AND process_revision=?' : ''}
                 ORDER BY seq ASC LIMIT 1`,
                [sessionId, itemId, ...(version ? [version.generation, version.revision] : [])]
              )
            ).rows[0];
            return row ? mapEventRow(row) : null;
          });
          const seq = nextSeq++;
          await this.insertEvent(tx, sessionId, seq, event);
          const row = { ...event, sessionId, seq };
          accepted.set(key, row);
          appended.push(row);
        }
        if (nextSeq !== num(head['next_event_seq']))
          await tx.query(
            'UPDATE sessions SET next_event_seq=?,updated_at=? WHERE id=? AND tenant_id=?',
            [nextSeq, await tx.now(), sessionId, scope.tenantId]
          );
        return appended;
      })
    );
  }

  async listEvents(
    scope: SessionTenantScope,
    sessionId: string,
    options: { afterSeq?: number; limit?: number }
  ): Promise<{ events: SessionEventRow[]; lastSeq: number }> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const result = await this.engine.query(
      `SELECT ${EVENT_COLUMNS} FROM session_events WHERE session_id=? AND seq>?
       ORDER BY seq ASC LIMIT ?`,
      [sessionId, options.afterSeq ?? -1, limit]
    );
    await this.eventHead(scope, sessionId);
    const events = result.rows.map(mapEventRow);
    return { events, lastSeq: events.at(-1)?.seq ?? options.afterSeq ?? -1 };
  }

  async listItemEvents(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[],
    throughSeq: number
  ): Promise<SessionEventRow[]> {
    await this.eventHead(scope, sessionId);
    if (!itemIds.length) return [];
    const rows = (
      await this.engine.query(
        `SELECT ${EVENT_COLUMNS} FROM session_events
         WHERE session_id=? AND item_id IN (${marks(itemIds)}) AND seq<=? ORDER BY seq`,
        [sessionId, ...itemIds, throughSeq]
      )
    ).rows;
    return rows.map(mapEventRow);
  }

  async eventHead(scope: SessionTenantScope, sessionId: string): Promise<number> {
    const row = (
      await this.engine.query('SELECT next_event_seq FROM sessions WHERE id=? AND tenant_id=?', [
        sessionId,
        scope.tenantId
      ])
    ).rows[0];
    if (!row) throw new SessionError('session_not_found', `session ${sessionId} not found`);
    return Math.max(0, num(row['next_event_seq']) - 1);
  }

  // ---- Item projection ----------------------------------------------------------------

  async foldItemEvent(
    scope: SessionTenantScope,
    sessionId: string,
    fold: ItemFoldInput
  ): Promise<FoldOutcome> {
    return this.coordinated(scope.tenantId, sessionId, () =>
      this.engine.transact(async (tx) => {
        // A lost insert race folds into the row that won it.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const existing = (
            await tx.query(
              `UPDATE session_items SET revision=revision WHERE session_id=? AND tenant_id=? AND id=?
               RETURNING revision, through_seq, payload`,
              [sessionId, scope.tenantId, fold.itemId]
            )
          ).rows[0];
          if (existing) {
            const item = foldProjectedItem(
              {
                throughSeq: num(existing['through_seq']),
                revision: num(existing['revision']),
                payload: (json(existing['payload']) ?? {}) as Record<string, unknown>
              },
              fold
            );
            if (!item) return { folded: false, revision: num(existing['revision']) };
            await tx.query(
              `UPDATE session_items SET revision=revision+1,through_seq=?,kind=?,parent_item_id=?,
                 audience=?,payload=?,updated_at=? WHERE session_id=? AND tenant_id=? AND id=?`,
              [
                fold.throughSeq,
                fold.kind,
                fold.parentItemId,
                fold.audience,
                JSON.stringify(item.payload),
                fold.now.toISOString(),
                sessionId,
                scope.tenantId,
                fold.itemId
              ]
            );
            return { folded: true, revision: num(existing['revision']) + 1 };
          }
          const item = foldProjectedItem(undefined, fold)!;
          const inserted = (
            await tx.query(
              `INSERT INTO session_items
               (id,session_id,tenant_id,kind,parent_item_id,audience,revision,through_seq,payload,updated_at)
               VALUES (?,?,?,?,?,?,1,?,?,?)
               ON CONFLICT(session_id,id) DO NOTHING RETURNING id`,
              [
                fold.itemId,
                sessionId,
                scope.tenantId,
                fold.kind,
                fold.parentItemId,
                fold.audience,
                fold.throughSeq,
                JSON.stringify(item.payload),
                fold.now.toISOString()
              ]
            )
          ).rows[0];
          if (inserted) return { folded: true, revision: 1 };
        }
        throw new Error('session_item_fold_lost');
      })
    );
  }

  async readItemEvidence(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[]
  ): Promise<SessionItemEvidence[]> {
    const selected = [...new Set(itemIds)];
    const items: SessionItemEvidence[] = [];
    for (let offset = 0; offset < selected.length; offset += 256) {
      const batch = selected.slice(offset, offset + 256);
      const result = await this.engine.query(
        `SELECT ${ITEM_COLUMNS} FROM session_items WHERE session_id=? AND tenant_id=?
         AND id IN (${marks(batch)}) ORDER BY id`,
        [sessionId, scope.tenantId, ...batch]
      );
      for (const row of result.rows) {
        const payload = (json(row['payload']) as Record<string, unknown> | null) ?? {};
        const fingerprint = `row-sha256:${requireDefaultSessionsHash().sha256Hex(stable(row))}`;
        items.push(
          sessionItemEvidence(
            mapItemRow(row, {
              kind: payload['kind'],
              runId: payload['runId'],
              callId: payload['callId'],
              tool: payload['tool'],
              sourceInputSeq: payload['sourceInputSeq'],
              inputSeq: payload['inputSeq']
            }),
            fingerprint
          )
        );
      }
    }
    return items;
  }

  async listProjectFileReceipts(scope: SessionTenantScope, sessionId: string) {
    const recovery = recoveryFilter(await this.conversationRecovery(sessionId));
    const { rows } = await this.engine.query(
      `SELECT ${ITEM_COLUMNS} FROM session_items
       WHERE tenant_id=? AND session_id=? AND workspace_file_receipt ${recovery.sql} ORDER BY through_seq`,
      [scope.tenantId, sessionId, ...recovery.params]
    );
    return rows.map((row) => ({
      item: mapItemRow(row),
      updatedAt: time(row['updated_at']).toISOString()
    }));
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
    if (options?.itemIds?.length === 0) return [];
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 1000);
    const recovery = recoveryFilter(await this.conversationRecovery(sessionId));
    const params: EngineValue[] = [
      sessionId,
      scope.tenantId,
      options?.afterSeq ?? -1,
      options?.beforeSeq ?? Number.MAX_SAFE_INTEGER,
      ...recovery.params
    ];
    let filters = recovery.sql;
    if (options?.itemIds) {
      filters += ` AND id IN (${marks(options.itemIds)})`;
      params.push(...options.itemIds);
    }
    if (options?.compactedOnly) filters += ' AND compacted';
    if (options?.actionableOnly)
      filters += ` AND ((kind='question' AND item_status='open')
        OR (kind='call' AND approval_status='pending'))`;
    if (options?.activePluginsOnly)
      filters += ` AND kind='call' AND plugin_state IN ('pending','mounting','mounted','releasing')`;
    if (options?.attentionOnly) filters += ' AND needs_attention';
    params.push(limit);
    const rows = (
      await this.engine.query(
        `SELECT ${ITEM_COLUMNS} FROM session_items
         WHERE session_id=? AND tenant_id=? AND through_seq>? AND through_seq<? ${filters}
         ORDER BY through_seq ${options?.beforeSeq === undefined ? 'ASC' : 'DESC'} LIMIT ?`,
        params
      )
    ).rows;
    const payloads = rows.map(
      (row) => (json(row['payload']) as Record<string, unknown> | null) ?? {}
    );
    const inputIds = rows.map((row, index) => {
      if (text(row['kind']) !== 'user_message') return null;
      const id = text(row['id']);
      const inputId = payloads[index]!['inputId'];
      return typeof inputId === 'string' && inputId
        ? inputId
        : id.startsWith('input:')
          ? id.slice(6)
          : null;
    });
    const answers = await this.answerInputIds(
      scope,
      sessionId,
      inputIds.filter((id): id is string => id !== null)
    );
    return rows.map((row, index) => {
      const inputId = inputIds[index];
      const payload = payloads[index]!;
      return mapItemRow(
        row,
        inputId && answers.has(inputId) ? { ...payload, origin: 'question-answer' } : payload
      );
    });
  }

  /** Inputs that answer a question, shown as one stable timeline question item. */
  private async answerInputIds(
    scope: SessionTenantScope,
    sessionId: string,
    inputIds: readonly string[]
  ): Promise<Set<string>> {
    if (inputIds.length === 0 || !(await this.hasTable('session_questions'))) return new Set();
    const result = await this.engine.query(
      `SELECT follow_up_input_id FROM session_questions
       WHERE session_id=? AND tenant_id=? AND follow_up_input_id IN (${marks(inputIds)})`,
      [sessionId, scope.tenantId, ...inputIds]
    );
    return new Set(result.rows.map((row) => text(row['follow_up_input_id'])));
  }

  async projectionOffset(
    scope: SessionTenantScope,
    sessionId: string,
    kind: string
  ): Promise<number> {
    const row = (
      await this.engine.query(
        `SELECT durable_offset FROM session_projection_offsets
         WHERE session_id=? AND source_kind='session' AND source_event_id='log' AND projection_kind=?
           AND EXISTS (SELECT 1 FROM sessions WHERE id=? AND tenant_id=?)`,
        [sessionId, kind, sessionId, scope.tenantId]
      )
    ).rows[0];
    return row ? num(row['durable_offset']) : -1;
  }

  async advanceProjectionOffset(
    scope: SessionTenantScope,
    sessionId: string,
    kind: string,
    throughSeq: number,
    now: Date
  ): Promise<void> {
    await this.engine.query(
      `INSERT INTO session_projection_offsets
       (session_id,source_kind,source_event_id,projection_kind,durable_offset,updated_at)
       SELECT id,'session','log',?,?,? FROM sessions WHERE id=? AND tenant_id=?
       ON CONFLICT(session_id,source_kind,source_event_id,projection_kind) DO UPDATE SET
         durable_offset=CASE WHEN session_projection_offsets.durable_offset > excluded.durable_offset
           THEN session_projection_offsets.durable_offset ELSE excluded.durable_offset END,
         updated_at=excluded.updated_at`,
      [kind, throughSeq, now.toISOString(), sessionId, scope.tenantId]
    );
  }

  async reconcileItemProjection(
    scope: SessionTenantScope,
    sessionId: string,
    snapshot: ItemProjectionSnapshot
  ): Promise<boolean> {
    return this.coordinated(scope.tenantId, sessionId, () =>
      this.engine.transact(async (tx) => {
        const head = await this.lockSession(tx, scope.tenantId, sessionId);
        if (!head || num(head['next_event_seq']) !== snapshot.nextEventSeq) return false;
        const stored = new Map(
          (
            await tx.query(
              `SELECT id,kind,parent_item_id,audience,revision,through_seq,payload FROM session_items
               WHERE session_id=? AND tenant_id=?`,
              [sessionId, scope.tenantId]
            )
          ).rows.map((row) => [text(row['id']), row])
        );
        const at = snapshot.now.toISOString();
        // Surviving rows keep their identities and timestamps when the rebuilt facts match.
        for (const item of snapshot.items) {
          const prior = stored.get(item.itemId);
          stored.delete(item.itemId);
          const values = [
            item.kind,
            item.parentItemId,
            item.audience,
            item.revision,
            item.throughSeq,
            JSON.stringify(item.payload),
            at
          ];
          if (!prior)
            await tx.query(
              `INSERT INTO session_items
               (kind,parent_item_id,audience,revision,through_seq,payload,updated_at,id,session_id,tenant_id)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
              [...values, item.itemId, sessionId, scope.tenantId]
            );
          else if (
            text(prior['kind']) !== item.kind ||
            (prior['parent_item_id'] ?? null) !== item.parentItemId ||
            text(prior['audience']) !== item.audience ||
            num(prior['revision']) !== item.revision ||
            num(prior['through_seq']) !== item.throughSeq ||
            stable(json(prior['payload'])) !== stable(item.payload)
          )
            await tx.query(
              `UPDATE session_items SET kind=?,parent_item_id=?,audience=?,revision=?,through_seq=?,
                 payload=?,updated_at=? WHERE id=? AND session_id=? AND tenant_id=?`,
              [...values, item.itemId, sessionId, scope.tenantId]
            );
        }
        const removed = [...stored.keys()];
        for (let offset = 0; offset < removed.length; offset += 256) {
          const batch = removed.slice(offset, offset + 256);
          await tx.query(
            `DELETE FROM session_items WHERE session_id=? AND tenant_id=? AND id IN (${marks(batch)})`,
            [sessionId, scope.tenantId, ...batch]
          );
        }
        await tx.query(
          `INSERT INTO session_projection_offsets
           (session_id,source_kind,source_event_id,projection_kind,durable_offset,updated_at)
           VALUES (?,'session','log',?,?,?)
           ON CONFLICT(session_id,source_kind,source_event_id,projection_kind)
           DO UPDATE SET durable_offset=excluded.durable_offset,updated_at=excluded.updated_at`,
          [sessionId, ITEM_PROJECTION_KIND, snapshot.through, at]
        );
        return true;
      })
    );
  }

  async resetItemProjection(scope: SessionTenantScope, sessionId: string): Promise<void> {
    await this.engine.transaction([
      {
        sql: 'DELETE FROM session_items WHERE session_id=? AND tenant_id=?',
        params: [sessionId, scope.tenantId]
      },
      {
        sql: `DELETE FROM session_projection_offsets WHERE session_id=? AND projection_kind=?
          AND EXISTS (SELECT 1 FROM sessions WHERE id=? AND tenant_id=?)`,
        params: [sessionId, ITEM_PROJECTION_KIND, sessionId, scope.tenantId]
      }
    ]);
  }

  // ---- Goals --------------------------------------------------------------------------

  async createGoal(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateGoalInput
  ): Promise<SessionGoalRecord> {
    return this.engine.transact(async (tx) => {
      await tx.lock(`session-goal/${input.goalId}`);
      const prior = (
        await tx.query(`SELECT ${GOAL_COLUMNS} FROM session_goals WHERE id=?`, [input.goalId])
      ).rows[0];
      if (prior) {
        const goal = mapGoalRow(prior);
        if (
          goal.tenantId !== scope.tenantId ||
          goal.sessionId !== sessionId ||
          (input.authorization &&
            (goal.authorization?.principalId !== input.authorization.principalId ||
              goal.authorization?.creationDigest !== input.authorization.creationDigest))
        )
          throw new SessionError('goal_revision_conflict', '目标创建凭据已用于其他内容。');
        return goal;
      }
      if (
        input.creationToken &&
        !(await this.consumeDraft(
          tx,
          scope.tenantId,
          input.authorization?.principalId,
          input.creationToken,
          input.now
        ))
      )
        throw new SessionError('draft_expired', '目标创建凭据已失效。');
      const session = await this.lockSession(tx, scope.tenantId, sessionId);
      if (!session) throw new SessionError('session_not_found', '会话不存在。');
      if (input.authorization) {
        const members = (
          await tx.query(
            `SELECT ${MEMBERSHIP_COLUMNS} FROM session_memberships WHERE session_id=? AND tenant_id=?`,
            [sessionId, scope.tenantId]
          )
        ).rows.map(mapMembership);
        const role = effectiveRole(members, 'human', input.authorization.principalId);
        if (
          text(session['lifecycle']) !== 'open' ||
          bool(session['dispatch_paused']) ||
          num(session['stop_epoch']) !== input.stopEpoch ||
          num(session['policy_revision']) !== input.authorization.policyRevision ||
          !role ||
          !roleAllows(role, 'input.submit')
        )
          throw new SessionError('goal_authorization_required', '目标授权或会话状态已变化。');
      }
      const row = (
        await tx.query(
          `INSERT INTO session_goals
           (id,session_id,tenant_id,revision,objective,status,next_wake,stop_epoch,quota,
            continuation_policy,created_at,updated_at,"authorization")
           VALUES (?,?,?,0,?,'active',?,?,?,?,?,?,?) RETURNING ${GOAL_COLUMNS}`,
          [
            input.goalId,
            sessionId,
            scope.tenantId,
            input.objective,
            input.nextWake?.toISOString() ?? null,
            input.stopEpoch,
            input.quota == null ? null : JSON.stringify(input.quota),
            input.continuationPolicy == null ? null : JSON.stringify(input.continuationPolicy),
            input.now.toISOString(),
            input.now.toISOString(),
            input.authorization == null ? null : JSON.stringify(input.authorization)
          ]
        )
      ).rows[0]!;
      return mapGoalRow(row);
    });
  }

  async updateGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string,
    patch: UpdateGoalPatch
  ): Promise<SessionGoalRecord> {
    const sets = ['revision=revision+1', 'updated_at=?'];
    const params: EngineValue[] = [patch.now.toISOString()];
    if (patch.status !== undefined) {
      sets.push('status=?');
      params.push(patch.status);
    }
    if (patch.authorization !== undefined) {
      sets.push('"authorization"=?');
      params.push(JSON.stringify(patch.authorization));
    }
    if (patch.nextWake !== undefined) {
      sets.push('next_wake=?');
      params.push(patch.nextWake?.toISOString() ?? null);
    }
    if (patch.completion !== undefined) {
      sets.push('completion=?');
      params.push(patch.completion === null ? null : JSON.stringify(patch.completion));
    }
    if (patch.attention !== undefined) {
      sets.push('attention=?');
      params.push(patch.attention === null ? null : JSON.stringify(patch.attention));
    }
    if (patch.stopEpoch !== undefined) {
      sets.push('stop_epoch=?');
      params.push(patch.stopEpoch);
    }
    return this.coordinated(scope.tenantId, sessionId, () =>
      this.engine.transact(async (tx) => {
        const session = await this.lockSession(tx, scope.tenantId, sessionId);
        const fence = patch.sessionFence;
        if (
          fence &&
          (!session ||
            text(session['lifecycle']) !== 'open' ||
            bool(session['dispatch_paused']) ||
            num(session['policy_revision']) !== fence.policyRevision ||
            num(session['control_revision']) !== fence.controlRevision ||
            num(session['stop_epoch']) !== fence.stopEpoch ||
            num(session['next_input_seq']) !== fence.nextInputSeq)
        )
          throw new SessionError('goal_revision_conflict', '目标完成依据已过期。');
        const updated = (
          await tx.query(
            `UPDATE session_goals SET ${sets.join(',')}
             WHERE id=? AND session_id=? AND tenant_id=? AND revision=? RETURNING ${GOAL_COLUMNS}`,
            [...params, goalId, sessionId, scope.tenantId, patch.expectedRevision]
          )
        ).rows[0];
        if (!updated) {
          const current = (
            await tx.query(
              'SELECT revision FROM session_goals WHERE id=? AND session_id=? AND tenant_id=?',
              [goalId, sessionId, scope.tenantId]
            )
          ).rows[0];
          if (!current) throw new SessionError('goal_not_found', `goal ${goalId} not found`);
          throw new SessionError(
            'goal_revision_conflict',
            `goal ${goalId} moved from revision ${patch.expectedRevision} to ${num(current['revision'])}`
          );
        }
        if (!session) throw new SessionError('session_not_found', `session ${sessionId} not found`);
        await this.appendNewEvents(tx, scope.tenantId, sessionId, [
          ...(patch.event ? [patch.event] : []),
          ...(patch.events ?? [])
        ]);
        return mapGoalRow(updated);
      })
    );
  }

  async getGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string
  ): Promise<SessionGoalRecord | null> {
    const row = (
      await this.engine.query(
        `SELECT ${GOAL_COLUMNS} FROM session_goals WHERE id=? AND session_id=? AND tenant_id=?`,
        [goalId, sessionId, scope.tenantId]
      )
    ).rows[0];
    return row ? mapGoalRow(row) : null;
  }

  async listGoals(scope: SessionTenantScope, sessionId: string): Promise<SessionGoalRecord[]> {
    const result = await this.engine.query(
      `SELECT ${GOAL_COLUMNS} FROM session_goals WHERE session_id=? AND tenant_id=?
       ORDER BY created_at ASC`,
      [sessionId, scope.tenantId]
    );
    return result.rows.map(mapGoalRow);
  }

  async nextGoalWake(): Promise<Date | null> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const { rows } = await this.engine.query(
      `SELECT next_wake FROM session_goals
       WHERE ${owned.sql} AND status='active' AND next_wake IS NOT NULL
       ORDER BY next_wake ASC LIMIT 1`,
      owned.params
    );
    return rows[0] ? time(rows[0]['next_wake']) : null;
  }

  async listDueGoals(
    now: Date,
    limit: number
  ): Promise<Array<{ tenantId: string; sessionId: string; goal: SessionGoalRecord }>> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const result = await this.engine.query(
      `SELECT ${GOAL_COLUMNS} FROM session_goals
       WHERE ${owned.sql} AND status='active' AND next_wake IS NOT NULL AND next_wake<=?
       ORDER BY next_wake ASC LIMIT ?`,
      [...owned.params, now.toISOString(), limit]
    );
    return result.rows.map((row) => ({
      tenantId: text(row['tenant_id']),
      sessionId: text(row['session_id']),
      goal: mapGoalRow(row)
    }));
  }
}

export const sessionsTable = defineTable({
  name: 'sessions',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workspace_id: { type: 'text' },
    owner_type: { type: 'text' },
    owner_id: { type: 'text' },
    lifecycle: { type: 'text' },
    title: { type: 'text' },
    title_source: { type: 'text', nullable: true },
    revision: { type: 'integer' },
    control_revision: { type: 'integer' },
    policy_revision: { type: 'integer' },
    stop_epoch: { type: 'integer' },
    dispatch_paused: { type: 'boolean' },
    main_run_id: { type: 'text', nullable: true },
    fork_origin: { type: 'json', nullable: true },
    next_input_seq: { type: 'integer' },
    next_event_seq: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    import_origin: { type: 'json', nullable: true },
    external_history: { type: 'boolean' },
    execution_scope: { type: 'text', nullable: true },
    authoring_agent_id: { type: 'text', nullable: true },
    authoring_draft_version: { type: 'integer', nullable: true },
    fork_source_session_id: { type: 'text', nullable: true, generated: true }
  }
});

export const sessionEventsTable = defineTable({
  name: 'session_events',
  columns: {
    session_id: { type: 'text' },
    seq: { type: 'integer' },
    event_id: { type: 'text' },
    schema_version: { type: 'integer' },
    source_kind: { type: 'text' },
    source_id: { type: 'text' },
    source_event_id: { type: 'text' },
    actor_type: { type: 'text' },
    actor_id: { type: 'text' },
    cause: { type: 'json', nullable: true },
    type: { type: 'text' },
    item_id: { type: 'text', nullable: true },
    item_revision: { type: 'integer', nullable: true },
    audience: { type: 'text' },
    payload: { type: 'json' },
    occurred_at: { type: 'timestamp' },
    process_sourced: { type: 'boolean', nullable: true, generated: true },
    process_generation: { type: 'integer', nullable: true, generated: true },
    process_revision: { type: 'integer', nullable: true, generated: true },
    has_decision: { type: 'boolean', nullable: true, generated: true },
    delegation_id: { type: 'text', nullable: true, generated: true }
  }
});

export const sessionInputsTable = defineTable({
  name: 'session_inputs',
  columns: {
    id: { type: 'text', primaryKey: true },
    session_id: { type: 'text' },
    tenant_id: { type: 'text' },
    input_seq: { type: 'integer' },
    actor_type: { type: 'text' },
    actor_id: { type: 'text' },
    authority_ceiling: { type: 'json' },
    kind: { type: 'text' },
    target_run_id: { type: 'text', nullable: true },
    expected_control_revision: { type: 'integer', nullable: true },
    content: { type: 'json' },
    attachment_version_ids: { type: 'json' },
    status: { type: 'text' },
    claim: { type: 'json', nullable: true },
    blocked_reason: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    queue_position: { type: 'integer', nullable: true },
    debug_agent_id: { type: 'text', nullable: true, generated: true },
    debug_user_id: { type: 'text', nullable: true, generated: true },
    claimed_by_run: { type: 'text', nullable: true, generated: true },
    adopted_by_run: { type: 'text', nullable: true, generated: true },
    continuation_run_id: { type: 'text', nullable: true, generated: true },
    discussion_review_input_id: { type: 'text', nullable: true, generated: true },
    quota_owner: { type: 'text', nullable: true, generated: true },
    answer_question_id: { type: 'text', nullable: true, generated: true },
    content_bytes: { type: 'integer', nullable: true }
  }
});

export const sessionItemsTable = defineTable({
  name: 'session_items',
  columns: {
    id: { type: 'text', primaryKey: true },
    session_id: { type: 'text' },
    tenant_id: { type: 'text' },
    kind: { type: 'text' },
    parent_item_id: { type: 'text', nullable: true },
    audience: { type: 'text' },
    revision: { type: 'integer' },
    through_seq: { type: 'integer' },
    payload: { type: 'json' },
    updated_at: { type: 'timestamp' },
    first_seq: { type: 'integer', nullable: true, generated: true },
    input_seq: { type: 'integer', nullable: true, generated: true },
    answering_input_seq: { type: 'integer', nullable: true, generated: true },
    source_input_seq: { type: 'integer', nullable: true, generated: true },
    compacted: { type: 'boolean', nullable: true, generated: true },
    item_status: { type: 'text', nullable: true, generated: true },
    approval_status: { type: 'text', nullable: true, generated: true },
    plugin_state: { type: 'text', nullable: true, generated: true },
    needs_attention: { type: 'boolean', nullable: true, generated: true },
    project_file_receipt: { type: 'boolean', nullable: true, generated: true },
    workspace_file_receipt: { type: 'boolean', nullable: true, generated: true }
  }
});

export const sessionDraftsTable = defineTable({
  name: 'session_drafts',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    actor_id: { type: 'text' },
    submission_token: { type: 'text' },
    consumed_at: { type: 'timestamp', nullable: true },
    created_at: { type: 'timestamp' },
    expires_at: { type: 'timestamp' },
    peer_binding: { type: 'json', nullable: true }
  }
});

export const sessionManagementCreationsTable = defineTable({
  name: 'session_management_creations',
  columns: {
    tenant_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    command_key: { type: 'text' },
    digest: { type: 'text' },
    session_id: { type: 'text' }
  }
});

export const sessionAliasesTable = defineTable({
  name: 'session_aliases',
  columns: {
    tenant_id: { type: 'text' },
    source_kind: { type: 'text' },
    source_id: { type: 'text' },
    session_id: { type: 'text' },
    created_at: { type: 'timestamp' }
  }
});

export const sessionControlsTable = defineTable({
  name: 'session_controls',
  columns: {
    control_token: { type: 'text', primaryKey: true },
    session_id: { type: 'text' },
    tenant_id: { type: 'text' },
    actor_type: { type: 'text' },
    actor_id: { type: 'text' },
    action: { type: 'text' },
    expected_control_revision: { type: 'integer' },
    outcome: { type: 'text' },
    result: { type: 'json', nullable: true },
    created_at: { type: 'timestamp' },
    settled_at: { type: 'timestamp', nullable: true },
    intent: { type: 'json', nullable: true }
  }
});

export const sessionDelegationResourcesTable = defineTable({
  name: 'session_delegation_resources',
  columns: {
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    resource_key: { type: 'text' },
    delegation_id: { type: 'text' },
    released_at: { type: 'timestamp', nullable: true }
  }
});

export const sessionGoalsTable = defineTable({
  name: 'session_goals',
  columns: {
    id: { type: 'text', primaryKey: true },
    session_id: { type: 'text' },
    tenant_id: { type: 'text' },
    revision: { type: 'integer' },
    objective: { type: 'text' },
    status: { type: 'text' },
    next_wake: { type: 'timestamp', nullable: true },
    stop_epoch: { type: 'integer' },
    quota: { type: 'json', nullable: true },
    continuation_policy: { type: 'json', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    authorization: { type: 'json', nullable: true },
    execution_scope: { type: 'text', nullable: true },
    attention: { type: 'json', nullable: true },
    completion: { type: 'json', nullable: true }
  }
});

export const sessionMembershipsTable = defineTable({
  name: 'session_memberships',
  columns: {
    id: { type: 'text', primaryKey: true },
    session_id: { type: 'text' },
    tenant_id: { type: 'text' },
    principal_type: { type: 'text' },
    principal_id: { type: 'text' },
    role: { type: 'text' },
    history_grant: { type: 'boolean' },
    history_from_input_seq: { type: 'integer', nullable: true },
    status: { type: 'text' },
    policy_revision: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  }
});

export const sessionProjectionOffsetsTable = defineTable({
  name: 'session_projection_offsets',
  columns: {
    session_id: { type: 'text' },
    source_kind: { type: 'text' },
    source_event_id: { type: 'text' },
    projection_kind: { type: 'text' },
    durable_offset: { type: 'integer' },
    updated_at: { type: 'timestamp' }
  }
});

export const sessionSubmissionsTable = defineTable({
  name: 'session_submissions',
  columns: {
    tenant_id: { type: 'text' },
    actor_id: { type: 'text' },
    submission_token: { type: 'text' },
    payload_digest: { type: 'text' },
    status: { type: 'text' },
    receipt: { type: 'json', nullable: true },
    session_id: { type: 'text', nullable: true },
    input_id: { type: 'text', nullable: true },
    reason: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' }
  }
});
