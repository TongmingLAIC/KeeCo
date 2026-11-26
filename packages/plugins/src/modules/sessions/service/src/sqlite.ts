import { reconcileItemConflict } from './projection-rebuild-sql.js';
import { prepareConversationEvent } from './conversation-events.js';
import {
  ProcessAppendGuard,
  prepareProcessEvent,
  assertProcessReplay
} from './process-event-integrity.js';
import { attentionSql, attentionSessionsSql } from './attention.js';
import { listedSessionSql } from './catalog-listing-sqlite.js';
import { sessionImportOriginSchema } from '@keeco/contracts';
/**
 * Desktop-lite adapter for the unified Session domain (A03 T06). It implements
 * the same ports as PgSessionStore over the desktop's single SQLite owner.
 *
 * Run rows are NOT owned here: `agent_runs` belongs to the A04 run ledger. The
 * binding step therefore goes through the injected SessionRunBindingPort so
 * the two owners stay honest about the cross-domain boundary. Everything else
 * (sessions, aliases, memberships, drafts, events, item projection, goals)
 * lives in this adapter's own tables.
 *
 * SQLite has one OS-locked owner and no interactive transactions: a mutating
 * method serializes on its logical key with `coordinate`, then commits all
 * writes as one statement batch. Because every writer in this adapter uses
 * the same key, the read-then-write window cannot interleave inside the store.
 */

import { requireDefaultSessionsHash, requireDefaultSessionsKeyOrder } from './platform-hash.js';
import { SqliteProjects } from './projects-sqlite.js';
import { newEntityId } from '@keeco/ids';
import type { SessionItemView } from '@keeco/contracts';
import { decodeBase64UrlBytes, encodeBase64UrlBytes, utf8Codec } from './codec.js';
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
  type SessionRecord,
  type SessionRunRole,
  type SealedExecutionStrategy
} from './domain.js';
import { assertCurrentAliasKind, readHistoricalContext } from './historical-context.js';
import { membershipEvent } from './membership-events.js';
import { sessionItemEvidence, type SessionItemEvidence } from './item-evidence.js';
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
  ITEM_PROJECTION_KIND,
  foldProjectedItem,
  type FoldOutcome,
  type ItemFoldInput,
  type ItemProjectionSnapshot,
  type SessionProjectionStore
} from './projection.js';
import type {
  CreateGoalInput,
  SessionGoalRecord,
  SessionGoalStore,
  UpdateGoalPatch
} from './goal-continuation.js';

// ---- Structural view of SqliteDatabase (no cross-package dependency) ----------

export type SessionSqlValue = string | number | null | Uint8Array;
export interface SessionSqlStatement {
  sql: string;
  params?: SessionSqlValue[];
  expectRows?: number;
  script?: boolean;
}
export interface SessionSqlResult {
  rows: Record<string, SessionSqlValue>[];
  changes: number;
}
/** The subset of @keeco/storage SqliteDatabase this adapter needs. */
export interface SessionSqliteDatabase {
  withCommitGuard?<T>(guards: readonly SessionSqlStatement[], work: () => Promise<T>): Promise<T>;
  query(sql: string, params?: SessionSqlValue[]): Promise<SessionSqlResult>;
  transaction(statements: SessionSqlStatement[]): Promise<SessionSqlResult[]>;
  coordinate<T>(key: string, work: () => Promise<T>): Promise<T>;
  migrate(domain: string, version: number, statements: SessionSqlStatement[]): Promise<void>;
}

// ---- Run binding boundary (A04 owns agent_runs) --------------------------------

export interface SessionRunBindingRequest {
  tenantId: string;
  sessionId: string;
  runId: string;
  runRole: SessionRunRole;
  parentRunId: string | null;
  sealedStrategy: SealedExecutionStrategy | null;
  stopEpoch: number | null;
  /** Snapshot stamped into a previously unbound run's sessionContext. */
  bindContext: {
    sessionId: string;
    policyRevision: number;
    digest: string;
    sourceInputSeq: number;
    sections: readonly unknown[];
  };
  now: Date;
}

export type SessionRunBindingResult =
  | { outcome: 'bound' }
  | { outcome: 'live_root_exists' }
  | { outcome: 'run_not_found' }
  | { outcome: 'run_already_bound'; sessionId: string };

/**
 * Implemented by the desktop RunStore (A04). The failure outcomes are mapped
 * to SessionError here so the port's error taxonomy stays in one place.
 */
export interface SessionRunBindingPort {
  bindSessionRun(request: SessionRunBindingRequest): Promise<SessionRunBindingResult>;
}

// ---- Row mapping ---------------------------------------------------------------

type Row = Record<string, SessionSqlValue>;
const num = (value: SessionSqlValue | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);
const text = (value: SessionSqlValue | undefined): string => String(value ?? '');
const bool = (value: SessionSqlValue | undefined): boolean => Number(value ?? 0) === 1;
const time = (value: SessionSqlValue | undefined): Date => new Date(Number(value ?? 0));
const json = (value: SessionSqlValue | undefined): unknown => {
  if (value === null || value === undefined || value === '') return null;
  return JSON.parse(String(value)) as unknown;
};

function mapSession(row: Row, recovery?: SessionSqlValue | undefined): SessionRecord {
  const origin = json(row['fork_origin']) as SessionRecord['forkOrigin'];
  return {
    id: text(row['id']),
    importOrigin: row['import_origin']
      ? sessionImportOriginSchema.parse(json(row['import_origin']))
      : null,
    conversationRecovery: (json(recovery) as SessionRecord['conversationRecovery']) ?? {
      version: 1,
      ranges: []
    },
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
        : (String(row['title_source']) as NonNullable<SessionRecord['titleSource']>),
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

function mapEventRow(row: Row): SessionEventRow {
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

const stable = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  // Key order comes from the sessions key-order port: Node installs the
  // store's ORIGINAL `localeCompare` (persisted fingerprints reproduce
  // byte-for-byte); the portable fallback is deterministic code-unit order
  // for realms without locale machinery (fresh mobile databases only — no
  // legacy rows exist there).
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    requireDefaultSessionsKeyOrder().compare(a, b)
  );
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`).join(',')}}`;
};

// -- portable base64url (phase 5b; shared codec module since phase 5d) -------
// The cursor is `${ISO}|${id}` UTF-8, base64url-encoded — previously via
// Node's Buffer. The shared `codec.ts` produces the EXACT same bytes (UTF-8
// via TextEncoder, RFC 4648 §5 alphabet, no padding) so cursors issued by
// any runtime round-trip in any other, with no Node builtin in the graph.
// Parity is pinned by tests comparing against Buffer directly; the domain
// error stays HERE (the codec is domain-free and reports null instead).

function decodeBase64Url(text: string): Uint8Array {
  const decoded = decodeBase64UrlBytes(text);
  if (decoded === null) {
    throw new SessionError('cursor_invalid', 'invalid session list cursor');
  }
  return decoded;
}

const encodeCursor = (at: Date, id: string): string =>
  encodeBase64UrlBytes(utf8Codec().encode(`${at.toISOString()}|${id}`));

function decodeCursor(cursor: string): [string, string] {
  const decoded = utf8Codec().decode(decodeBase64Url(cursor));
  const separator = decoded.lastIndexOf('|');
  if (separator < 0) throw new SessionError('cursor_invalid', 'invalid session list cursor');
  return [decoded.slice(0, separator), decoded.slice(separator + 1)];
}

export const SQLITE_SESSION_RECOVERY_FILTER = `NOT EXISTS (
  SELECT 1 FROM json_each(COALESCE((SELECT e.payload FROM session_events e
      WHERE e.session_id=session_items.session_id AND e.type='session.conversation_restored'
      ORDER BY e.seq DESC LIMIT 1), '{"recovery":{"ranges":[]}}'), '$.recovery.ranges') rr
  WHERE (
    (CAST(COALESCE(json_extract(session_items.payload,'$.firstSeq'), session_items.through_seq) AS INTEGER)
       > CAST(json_extract(rr.value,'$.afterEventSeq') AS INTEGER)
     AND CAST(COALESCE(json_extract(session_items.payload,'$.firstSeq'), session_items.through_seq) AS INTEGER)
       <= CAST(json_extract(rr.value,'$.throughEventSeq') AS INTEGER))
    OR EXISTS (
      SELECT 1 FROM (SELECT json_extract(session_items.payload,'$.inputSeq') AS v
        UNION ALL SELECT json_extract(session_items.payload,'$.answeringInputSeq')
        UNION ALL SELECT json_extract(session_items.payload,'$.sourceInputSeq')
          WHERE json_type(session_items.payload,'$.inputSeq') IS NOT 'integer'
            AND json_type(session_items.payload,'$.answeringInputSeq') IS NOT 'integer') s
      WHERE s.v IS NOT NULL AND typeof(s.v)='integer'
        AND s.v >= CAST(json_extract(rr.value,'$.fromInputSeq') AS INTEGER)
        AND s.v <= CAST(json_extract(rr.value,'$.throughInputSeq') AS INTEGER))
  ))`;

// ---- Store ----------------------------------------------------------------------

export class SqliteSessionStore implements SessionStore, SessionProjectionStore, SessionGoalStore {
  constructor(
    private readonly database: SessionSqliteDatabase,
    private readonly runs: SessionRunBindingPort
  ) {}

  /** Idempotent; matches migration 0164 plus the later columns this port uses. */
  async initialize(): Promise<void> {
    await this.database.coordinate('sessions:initialize', async () => {
      // Recheck the recorded step's checksum on restart. Always submit the latest
      // step so the driver can reject a database created by a newer runtime.
      const recorded = await this.database.query(
        'SELECT version FROM keeco_schema_versions WHERE domain=?',
        ['sessions']
      );
      const version = Number(recorded.rows[0]?.['version'] ?? 0);
      if (version <= 1)
        await this.database.migrate('sessions', 1, [
          {
            sql: `CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          owner_type TEXT NOT NULL DEFAULT 'human',
          owner_id TEXT NOT NULL,
          lifecycle TEXT NOT NULL DEFAULT 'open'
            CHECK (lifecycle IN ('open','archived','tombstoned')),
          title TEXT NOT NULL DEFAULT '',
          title_source TEXT,
          revision INTEGER NOT NULL DEFAULT 0,
          control_revision INTEGER NOT NULL DEFAULT 0,
          policy_revision INTEGER NOT NULL DEFAULT 0,
          stop_epoch INTEGER NOT NULL DEFAULT 0,
          dispatch_paused INTEGER NOT NULL DEFAULT 0,
          main_run_id TEXT,
          fork_origin TEXT CHECK (fork_origin IS NULL OR json_valid(fork_origin)),
          next_input_seq INTEGER NOT NULL DEFAULT 1,
          next_event_seq INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`
          },
          {
            sql: 'CREATE INDEX IF NOT EXISTS sessions_scope_idx ON sessions(tenant_id,workspace_id,updated_at DESC)'
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_aliases (
          tenant_id TEXT NOT NULL, source_kind TEXT NOT NULL, source_id TEXT NOT NULL,
          session_id TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, source_kind, source_id))`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_memberships (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
          principal_type TEXT NOT NULL, principal_id TEXT NOT NULL, role TEXT NOT NULL,
          history_grant INTEGER NOT NULL DEFAULT 0, history_from_input_seq INTEGER,
          status TEXT NOT NULL DEFAULT 'active', policy_revision INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE (session_id, principal_type, principal_id))`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_drafts (
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
          submission_token TEXT NOT NULL UNIQUE, consumed_at INTEGER,
          created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_submissions (
          tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL, submission_token TEXT NOT NULL,
          payload_digest TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'accepted',
          receipt TEXT, session_id TEXT, input_id TEXT, reason TEXT, created_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, actor_id, submission_token))`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_controls (
          control_token TEXT PRIMARY KEY, session_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
          actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL,
          expected_control_revision INTEGER NOT NULL, outcome TEXT NOT NULL DEFAULT 'pending',
          result TEXT, intent TEXT, created_at INTEGER NOT NULL, settled_at INTEGER)`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_inputs (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
          input_seq INTEGER NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL,
          authority_ceiling TEXT NOT NULL DEFAULT 'null', kind TEXT NOT NULL,
          target_run_id TEXT, expected_control_revision INTEGER,
          content TEXT NOT NULL, attachment_version_ids TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'accepted', claim TEXT, blocked_reason TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE (session_id, input_seq))`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_events (
          session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL,
          schema_version INTEGER NOT NULL DEFAULT 1, source_kind TEXT NOT NULL,
          source_id TEXT NOT NULL, source_event_id TEXT NOT NULL,
          actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, cause TEXT, type TEXT NOT NULL,
          item_id TEXT, item_revision INTEGER, audience TEXT NOT NULL DEFAULT 'members',
          payload TEXT NOT NULL, occurred_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, seq),
          UNIQUE (session_id, source_kind, source_event_id))`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_items (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
          kind TEXT NOT NULL, parent_item_id TEXT, audience TEXT NOT NULL DEFAULT 'members',
          revision INTEGER NOT NULL DEFAULT 0, through_seq INTEGER NOT NULL DEFAULT 0,
          payload TEXT NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE (session_id, id))`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_projection_offsets (
          session_id TEXT NOT NULL, source_kind TEXT NOT NULL, source_event_id TEXT NOT NULL,
          projection_kind TEXT NOT NULL, durable_offset INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, source_kind, source_event_id, projection_kind))`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_goals (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0, objective TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active', next_wake INTEGER,
          stop_epoch INTEGER NOT NULL DEFAULT 0, quota TEXT, continuation_policy TEXT,
          "authorization" TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
          },
          {
            sql: 'CREATE INDEX IF NOT EXISTS session_goals_due_idx ON session_goals(status,next_wake)'
          },
          {
            sql: 'CREATE INDEX IF NOT EXISTS session_inputs_queue_idx ON session_inputs(session_id,input_seq)'
          }
        ]);
      // v2: the durable question and delegation facts live in the SESSION domain,
      // not in A04's agent-runtime domain. Owners were split ambiguously in the
      // first pass (agent_runtime's ledger comment assigns these tables to the
      // session domain; the recovery comment called them A04-owned), so this
      // migration is the single local DDL authority and A04/queries stay
      // read-only. A04's `agent_runs` domain remains independent; no FK is
      // declared across domains, only the shared column contract (timestamps are
      // INTEGER epoch ms here, unlike agent_runs' ISO TEXT). Order: A02's owner
      // applies `sessions` v1 then v2 at boot before any admission, recovery or
      // Run submit reads these tables; every reader still probes table existence
      // and treats absence as "no such durable fact", never as "assume provided".
      if (version <= 2)
        await this.database.migrate('sessions', 2, [
          {
            sql: `CREATE TABLE IF NOT EXISTS session_questions (
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          question_id TEXT NOT NULL,
          question TEXT NOT NULL,
          options TEXT,
          blocking TEXT NOT NULL CHECK (blocking IN ('none','dependencies','run')),
          asked_by_run TEXT,
          waiting_delegation_ids TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL CHECK (status IN ('asked','answered')),
          answer TEXT,
          answered_by_type TEXT CHECK (answered_by_type IN ('human','agent','service')),
          answered_by_id TEXT,
          answered_at INTEGER,
          follow_up_input_id TEXT,
          source_input_seq INTEGER CHECK (source_input_seq IS NULL OR source_input_seq > 0),
          follow_up_requested INTEGER NOT NULL DEFAULT 0,
          answer_effects_pending INTEGER NOT NULL DEFAULT 0,
          answer_recovery_after INTEGER,
          source_key TEXT,
          response_mode TEXT NOT NULL DEFAULT 'continue'
            CHECK (response_mode IN ('continue','respond')),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, session_id, question_id),
          CHECK (NOT answer_effects_pending OR status='answered')
        )`
          },
          {
            sql: `CREATE INDEX IF NOT EXISTS session_questions_open_idx
          ON session_questions (tenant_id, session_id) WHERE status='asked'`
          },
          {
            sql: `CREATE UNIQUE INDEX IF NOT EXISTS session_questions_source_key
          ON session_questions (tenant_id, session_id, source_key) WHERE source_key IS NOT NULL`
          },
          {
            sql: `CREATE INDEX IF NOT EXISTS session_question_answer_recovery_idx
          ON session_questions (answer_recovery_after, tenant_id, session_id)
          WHERE answer_effects_pending=1`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_delegations (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          parent_run_id TEXT NOT NULL,
          child_run_id TEXT,
          kind TEXT NOT NULL CHECK (kind IN ('task','code')),
          task_prompt TEXT NOT NULL,
          result_schema TEXT NOT NULL,
          context TEXT NOT NULL,
          recovery_capability TEXT
            CHECK (recovery_capability IN ('replay_safe','unknown_writes')),
          depth INTEGER NOT NULL CHECK (depth > 0),
          resource_keys TEXT NOT NULL DEFAULT '[]',
          wait_for TEXT NOT NULL DEFAULT '[]',
          state TEXT NOT NULL CHECK (state IN ('pending','dispatched','waiting_question',
            'awaiting_resolution','settled','failed','canceled')),
          result TEXT,
          result_digest TEXT,
          result_valid INTEGER,
          failure TEXT,
          created_by_type TEXT NOT NULL CHECK (created_by_type IN ('human','agent','service')),
          created_by_id TEXT NOT NULL,
          authority_ceiling TEXT NOT NULL DEFAULT 'null',
          execution_scope TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`
          },
          {
            sql: `CREATE INDEX IF NOT EXISTS session_delegations_session_idx
          ON session_delegations (session_id, created_at)`
          },
          {
            sql: `CREATE INDEX IF NOT EXISTS session_delegations_parent_active_idx
          ON session_delegations (tenant_id, session_id, parent_run_id)
          WHERE state IN ('pending','dispatched','waiting_question','awaiting_resolution')`
          },
          {
            sql: `CREATE UNIQUE INDEX IF NOT EXISTS session_delegations_child_run_key
          ON session_delegations (child_run_id) WHERE child_run_id IS NOT NULL`
          },
          {
            sql: `CREATE TABLE IF NOT EXISTS session_delegation_resources (
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          resource_key TEXT NOT NULL,
          delegation_id TEXT NOT NULL,
          released_at INTEGER,
          PRIMARY KEY (tenant_id, session_id, resource_key)
        )`
          },
          {
            sql: `CREATE INDEX IF NOT EXISTS session_delegation_resources_holder_idx
          ON session_delegation_resources (tenant_id, session_id, delegation_id)
          WHERE released_at IS NULL`
          }
        ]);
      if (version <= 3)
        await this.database.migrate('sessions', 3, [
          {
            sql: 'ALTER TABLE session_goals ADD COLUMN attention TEXT CHECK (attention IS NULL OR json_valid(attention))'
          }
        ]);
      if (version <= 4)
        await this.database.migrate('sessions', 4, [
          {
            sql: 'ALTER TABLE session_goals ADD COLUMN completion TEXT CHECK (completion IS NULL OR json_valid(completion))'
          }
        ]);
      // The companion pump pages through run-raised questions by ID within each session.
      if (version <= 4)
        await this.database.migrate('sessions', 5, [
          {
            sql: `CREATE INDEX IF NOT EXISTS session_questions_companion_pending_idx
          ON session_questions (tenant_id, session_id, question_id)
          WHERE status='asked' AND asked_by_run IS NOT NULL`
          }
        ]);
      // v6 (migration 0422): a queued message can take a position ahead of its
      // sequence, when the user sends it now or moves it by hand.
      if (version <= 5)
        await this.database.migrate('sessions', 6, [
          { sql: 'ALTER TABLE session_inputs ADD COLUMN queue_position INTEGER' }
        ]);
      await this.database.migrate('sessions', 7, [
        {
          sql: `CREATE INDEX IF NOT EXISTS session_delegations_active_outbound_idx
          ON session_delegations (session_id, tenant_id)
          WHERE execution_scope IS NOT NULL AND state IN ('pending','dispatched')`
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS session_delegations_active_local_idx
          ON session_delegations (session_id, tenant_id)
          WHERE execution_scope IS NULL AND state IN ('pending','dispatched')`
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS session_controls_unsettled_idx
          ON session_controls (session_id, tenant_id, created_at)
          WHERE settled_at IS NULL AND intent IS NOT NULL AND result IS NOT NULL`
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS session_events_session_type_event_idx
          ON session_events (session_id, type, event_id)`
        },
        {
          sql: `CREATE INDEX IF NOT EXISTS session_events_session_type_seq_idx
          ON session_events (session_id, type, seq DESC)`
        }
      ]);
      await this.database.migrate('session-import-origin', 1, [
        {
          sql: 'ALTER TABLE sessions ADD COLUMN import_origin TEXT CHECK (import_origin IS NULL OR json_valid(import_origin))'
        }
      ]);
      await this.database.migrate('session-external-history', 1, [
        { sql: 'ALTER TABLE sessions ADD COLUMN external_history INTEGER NOT NULL DEFAULT 0' }
      ]);
    });
  }

  private lockKey(tenantId: string, sessionId: string): string {
    return `session:${tenantId}:${sessionId}`;
  }

  // ---- Identity ------------------------------------------------------------------

  async getDraftId(
    scope: SessionTenantScope,
    actorId: string,
    token: string
  ): Promise<string | null> {
    const result = await this.database.query(
      'SELECT id FROM session_drafts WHERE tenant_id=? AND actor_id=? AND submission_token=?',
      [scope.tenantId, actorId, token]
    );
    return result.rows[0] ? text(result.rows[0]['id']) : null;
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
    // Serialize per SOURCE, not per fork id: the source lineage fact takes the
    // source's next seq, so concurrent forks of one source must not collide.
    return this.database.coordinate(
      `session-fork:${input.tenantId}:${input.origin.sourceSessionId}`,
      async () => {
        const prior = await this.database.query('SELECT * FROM sessions WHERE id=?', [
          input.sessionId
        ]);
        const existing = prior.rows[0];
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
        const source = (
          await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
            input.origin.sourceSessionId,
            input.tenantId
          ])
        ).rows[0];
        const member = source
          ? (
              await this.database.query(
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
        const sourceSeq = num(source['next_event_seq']);
        const statements: SessionSqlStatement[] = [];
        if (input.creationToken) {
          const consumed = await this.database.query(
            `SELECT 1 FROM session_drafts WHERE tenant_id=? AND actor_id=? AND submission_token=?
           AND consumed_at IS NULL AND expires_at>?`,
            [input.tenantId, input.ownerId, input.creationToken, input.now.getTime()]
          );
          if (!consumed.rows[0]) throw new SessionError('draft_expired', '分支创建凭据已失效。');
          statements.push({
            sql: 'UPDATE session_drafts SET consumed_at=? WHERE tenant_id=? AND actor_id=? AND submission_token=?',
            params: [input.now.getTime(), input.tenantId, input.ownerId, input.creationToken]
          });
        }
        statements.push(
          {
            sql: `INSERT INTO sessions
            (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,fork_origin,next_event_seq,created_at,updated_at)
            VALUES (?,?,?,?,?,'open',?,?,1,?,?)`,
            params: [
              input.sessionId,
              input.tenantId,
              input.workspaceId,
              input.ownerType,
              input.ownerId,
              input.title,
              JSON.stringify(input.origin),
              input.now.getTime(),
              input.now.getTime()
            ]
          },
          {
            sql: `INSERT INTO session_memberships
            (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,policy_revision,created_at,updated_at)
            VALUES (?,?,?,?,?,'owner',1,'active',0,?,?)`,
            params: [
              newEntityId(),
              input.sessionId,
              input.tenantId,
              input.ownerType,
              input.ownerId,
              input.now.getTime(),
              input.now.getTime()
            ]
          },
          {
            sql: `INSERT INTO session_events
            (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,actor_type,actor_id,type,audience,payload,occurred_at,item_id)
            VALUES (?,?,?,1,'session',?,?,?,?,'session.forked','owner',?,?,NULL)`,
            params: [
              text(source['id']),
              sourceSeq,
              `fork:${input.sessionId}:of-source`,
              text(source['id']),
              `fork:${input.sessionId}:of-source`,
              input.ownerType,
              input.ownerId,
              JSON.stringify({
                forkSessionId: input.sessionId,
                throughSeq: input.origin.throughSeq
              }),
              input.now.getTime()
            ]
          },
          {
            sql: `INSERT INTO session_events
            (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,actor_type,actor_id,type,audience,payload,occurred_at,item_id)
            VALUES (?,0,?,1,'session',?,?,?,?,'fork.created','members',?,?,?)`,
            params: [
              input.sessionId,
              `fork:${input.sessionId}:created`,
              input.sessionId,
              `fork:${input.sessionId}:created`,
              input.ownerType,
              input.ownerId,
              JSON.stringify({
                sourceSessionId: text(source['id']),
                throughSeq: input.origin.throughSeq,
                contextRef: input.origin.contextRef,
                sourceInputSeq: 1,
                summary: '已建立分支，未复制队列、审批或正在运行的任务。'
              }),
              input.now.getTime(),
              `fork:${input.sessionId}`
            ]
          },
          {
            sql: 'UPDATE sessions SET next_event_seq=next_event_seq+1,updated_at=? WHERE id=?',
            params: [input.now.getTime(), text(source['id'])]
          }
        );
        await this.database.transaction(statements);
        const created = await this.database.query('SELECT * FROM sessions WHERE id=?', [
          input.sessionId
        ]);
        return { session: mapSession(created.rows[0]!), replayed: false };
      }
    );
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const imported = input.importOrigin
      ? sessionImportOriginSchema.parse(input.importOrigin)
      : null;
    if (imported && (imported.sourceSessionId === input.sessionId || input.ownerType !== 'human'))
      throw new Error('session_import_identity_conflict');
    for (const alias of input.aliases ?? []) assertCurrentAliasKind(alias.sourceKind);
    return this.database.coordinate(
      input.management
        ? `session-management:${input.tenantId}:${input.ownerId}:${input.management.commandKey}`
        : this.lockKey(input.tenantId, input.sessionId),
      async () => {
        if (imported) {
          const prior = await this.getSession({ tenantId: input.tenantId }, input.sessionId);
          if (prior) {
            if (
              prior.ownerId !== input.ownerId ||
              prior.lifecycle === 'tombstoned' ||
              JSON.stringify(prior.importOrigin) !== JSON.stringify(imported)
            )
              throw new Error('session_import_identity_conflict');
            return prior;
          }
        }
        let managementDigest: string | undefined;
        if (input.management) {
          if (input.ownerType !== 'human') throw new Error('session_management_identity_denied');
          managementDigest = requireDefaultSessionsHash().sha256Hex(
            JSON.stringify([input.title, input.workspaceId, input.management.projectId ?? null])
          );
          const prior = (
            await this.database.query(
              'SELECT digest,session_id FROM session_management_creations WHERE tenant_id=? AND owner_user_id=? AND command_key=?',
              [input.tenantId, input.ownerId, input.management.commandKey]
            )
          ).rows[0];
          if (prior) {
            if (prior['digest'] !== managementDigest) throw new Error('session_creation_conflict');
            const current = await this.getSession(
              { tenantId: input.tenantId },
              String(prior['session_id'])
            );
            if (!current || current.ownerId !== input.ownerId || current.lifecycle === 'tombstoned')
              throw new Error('session_not_accessible');
            return current;
          }
          // Resolve the account owner through the same project identity check.
          await new SqliteProjects(this.database).list({
            tenantId: input.tenantId,
            userId: input.ownerId
          });
        }
        const statements: SessionSqlStatement[] = [
          {
            sql: `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,created_at,updated_at,external_history)
            VALUES (?,?,?,?,?,'open',?,?,?,?)
            ON CONFLICT(id) DO NOTHING`,
            params: [
              input.sessionId,
              input.tenantId,
              input.workspaceId,
              input.ownerType,
              input.ownerId,
              input.title,
              input.now.getTime(),
              input.now.getTime(),
              input.management?.externalHistory ? 1 : 0
            ]
          }
        ];
        for (const alias of input.aliases ?? [])
          statements.push({
            sql: `INSERT INTO session_aliases (tenant_id,source_kind,source_id,session_id,created_at)
            VALUES (?,?,?,?,?) ON CONFLICT(tenant_id,source_kind,source_id) DO NOTHING`,
            params: [
              input.tenantId,
              alias.sourceKind,
              alias.sourceId,
              input.sessionId,
              input.now.getTime()
            ]
          });
        statements.push({
          sql: `INSERT INTO session_memberships
          (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,policy_revision,created_at,updated_at)
          VALUES (?,?,?,?,?,'owner',1,'active',0,?,?)
          ON CONFLICT(session_id,principal_type,principal_id) DO NOTHING`,
          params: [
            newEntityId(),
            input.sessionId,
            input.tenantId,
            input.ownerType,
            input.ownerId,
            input.now.getTime(),
            input.now.getTime()
          ]
        });
        if (imported)
          statements.push({
            sql: 'UPDATE sessions SET import_origin=? WHERE id=? AND tenant_id=? AND owner_id=? AND import_origin IS NULL RETURNING id',
            params: [JSON.stringify(imported), input.sessionId, input.tenantId, input.ownerId],
            expectRows: 1
          });
        if (input.management) {
          const admission = await new SqliteProjects(this.database).admit({
            tenantId: input.tenantId,
            sessionId: input.sessionId,
            userId: input.ownerId,
            newSession: true,
            ...(input.management.projectId
              ? { requestedProjectId: input.management.projectId }
              : {})
          });
          if (!admission.ok) throw new Error('project_not_accessible');
          statements.push(
            ...(admission.statements ?? []),
            {
              sql: "UPDATE sessions SET title_source='delegated' WHERE id=?",
              params: [input.sessionId]
            },
            {
              sql: 'INSERT INTO session_management_creations VALUES(?,?,?,?,?)',
              params: [
                input.tenantId,
                input.ownerId,
                input.management.commandKey,
                managementDigest!,
                input.sessionId
              ]
            }
          );
        }
        await this.database.transaction(statements);
        const row = (
          await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
            input.sessionId,
            input.tenantId
          ])
        ).rows[0];
        if (!row) throw new SessionError('session_not_found', 'session disappeared after insert');
        return mapSession(row);
      }
    );
  }

  async ensureSessionByAlias(
    input: EnsureSessionByAliasInput
  ): Promise<{ session: SessionRecord; created: boolean }> {
    assertCurrentAliasKind(input.sourceKind);
    return this.database.coordinate(
      `alias:${input.tenantId}:${input.sourceKind}:${input.sourceId}`,
      async () => {
        const found = (
          await this.database.query(
            'SELECT session_id FROM session_aliases WHERE tenant_id=? AND source_kind=? AND source_id=?',
            [input.tenantId, input.sourceKind, input.sourceId]
          )
        ).rows[0];
        if (found) {
          const session = (
            await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
              text(found['session_id']),
              input.tenantId
            ])
          ).rows[0];
          if (!session)
            throw new SessionError('session_not_found', 'alias points at a missing session');
          return { session: mapSession(session), created: false };
        }
        const sessionId = newEntityId();
        const now = input.now.getTime();
        const project = input.projectId
          ? await new SqliteProjects(this.database).admit({
              tenantId: input.tenantId,
              userId: input.ownerType === 'human' ? input.ownerId : null,
              sessionId,
              newSession: true,
              requestedProjectId: input.projectId
            })
          : undefined;
        if (project && !project.ok) throw new Error('project_not_accessible');
        await this.database.transaction([
          {
            sql: `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,lifecycle,title,created_at,updated_at)
              VALUES (?,?,?,?,?,'open',?,?,?)`,
            params: [
              sessionId,
              input.tenantId,
              input.workspaceId,
              input.ownerType,
              input.ownerId,
              input.title,
              now,
              now
            ]
          },
          {
            sql: 'INSERT INTO session_aliases (tenant_id,source_kind,source_id,session_id,created_at) VALUES (?,?,?,?,?)',
            params: [input.tenantId, input.sourceKind, input.sourceId, sessionId, now]
          },
          {
            sql: `INSERT INTO session_memberships
              (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,policy_revision,created_at,updated_at)
              VALUES (?,?,?,?,?,'owner',1,'active',0,?,?)`,
            params: [
              newEntityId(),
              sessionId,
              input.tenantId,
              input.ownerType,
              input.ownerId,
              now,
              now
            ]
          },
          ...(project?.statements ?? [])
        ]);
        const created = await this.database.query('SELECT * FROM sessions WHERE id=?', [sessionId]);
        return { session: mapSession(created.rows[0]!), created: true };
      }
    );
  }

  async getSession(scope: SessionTenantScope, sessionId: string): Promise<SessionRecord | null> {
    const row = (
      await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
        sessionId,
        scope.tenantId
      ])
    ).rows[0];
    if (!row) return null;
    const recovery = (
      await this.database.query(
        `SELECT payload FROM session_events WHERE session_id=? AND type='session.conversation_restored'
         ORDER BY seq DESC LIMIT 1`,
        [sessionId]
      )
    ).rows[0];
    return mapSession(row, recovery ? JSON.stringify(json(recovery['payload'])) : undefined);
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
    const result = await this.database.query(
      `SELECT id,title,lifecycle,json_extract(fork_origin,'$.throughSeq') AS through_seq,updated_at
       FROM sessions WHERE tenant_id=? AND json_extract(fork_origin,'$.sourceSessionId')=?
       ORDER BY updated_at DESC LIMIT ?`,
      [scope.tenantId, sessionId, limit]
    );
    return result.rows.map((row) => ({
      sessionId: text(row['id']),
      title: text(row['title']),
      lifecycle: text(row['lifecycle']),
      throughSeq: num(row['through_seq']),
      updatedAt: time(row['updated_at'])
    }));
  }

  async resolveAlias(
    tenantId: string,
    sourceKind: SessionAliasSourceKind,
    sourceId: string
  ): Promise<SessionAliasRecord | null> {
    const row = (
      await this.database.query(
        'SELECT * FROM session_aliases WHERE tenant_id=? AND source_kind=? AND source_id=?',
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
    const params: SessionSqlValue[] = [scope.workspaceId];
    const subjectClause = subjects.map(() => '(m.tenant_id=? AND m.principal_id=?)').join(' OR ');
    for (const subject of subjects) params.push(subject.tenantId, subject.userId);
    let cursorFilter = '';
    if (options?.cursor) {
      const [at, id] = decodeCursor(options.cursor);
      cursorFilter = ' AND (s.updated_at < ? OR (s.updated_at = ? AND s.id < ?))';
      const stamp = new Date(at).getTime();
      params.push(stamp, stamp, id);
    }
    // Data-only hosts have no execution ledger. Never require model setup to read questions.
    const hasRunLedger =
      options?.attentionOnly &&
      (
        await this.database.query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_runs'"
        )
      ).rows.length > 0;
    let attentionFilter = options?.attentionOnly
      ? ` AND ${attentionSessionsSql('sqlite', !!hasRunLedger)}`
      : '';
    if (options?.sessionIds) {
      attentionFilter += options.sessionIds.length
        ? ` AND s.id IN (${options.sessionIds.map(() => '?').join(',')})`
        : ' AND 0';
      params.push(...options.sessionIds);
    }
    params.push(limit + 1);
    const result = await this.database.query(
      `SELECT s.* FROM sessions s
       WHERE s.workspace_id=? AND s.lifecycle<>'tombstoned' AND ${listedSessionSql}
         AND EXISTS (SELECT 1 FROM session_memberships m
           WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id AND m.principal_type='human'
             AND m.status='active' AND (${subjectClause}))
         AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=s.id AND i.tenant_id=s.tenant_id
           AND i.input_seq=1 AND json_extract(i.authority_ceiling,'$.executionBinding.agentDebug.agentId') IS NOT NULL)
         ${options?.runningOnly ? "AND s.lifecycle='open' AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id=s.id AND r.tenant_id=s.tenant_id AND r.run_role IN ('root','continuation') AND r.parent_run_id IS NULL AND r.status='running')" : ''}
         ${cursorFilter} ${attentionFilter}
       ORDER BY s.updated_at DESC, s.id DESC LIMIT ?`,
      params
    );
    const rows = result.rows.slice(0, limit);
    const last = rows.at(-1);
    return {
      sessions: rows.map((row) => mapSession(row)),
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
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const result = await this.database.query(
      `SELECT s.* FROM sessions s
       WHERE s.tenant_id=? AND s.workspace_id=? AND s.lifecycle<>'tombstoned'
         AND EXISTS (SELECT 1 FROM session_inputs i
           WHERE i.session_id=s.id AND i.tenant_id=s.tenant_id AND i.input_seq=1
             AND json_extract(i.authority_ceiling,'$.executionBinding.agentDebug.agentId')=?
             AND json_extract(i.authority_ceiling,'$.executionBinding.principal.subject.kind')='user'
             AND json_extract(i.authority_ceiling,'$.executionBinding.principal.subject.id')=?)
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
    now: Date,
    source: 'manual' | 'requested' | 'auto' | 'delegated' = 'manual'
  ): Promise<RenameOutcome> {
    return this.revisionCas(scope, sessionId, expectedRevision, now, {
      sql: 'UPDATE sessions SET title=?,title_source=?,revision=revision+1,updated_at=? WHERE id=? AND tenant_id=? AND revision=?',
      params: [title, source, now.getTime(), sessionId, scope.tenantId, expectedRevision]
    }).then((result) =>
      result.outcome === 'ok'
        ? { outcome: 'renamed' as const, session: result.session }
        : { outcome: 'revision_conflict' as const, session: result.session }
    );
  }

  async setLifecycle(
    scope: SessionTenantScope,
    sessionId: string,
    lifecycle: SessionLifecycle,
    expectedRevision: number,
    now: Date
  ): Promise<LifecycleOutcome> {
    return this.revisionCas(scope, sessionId, expectedRevision, now, {
      sql: 'UPDATE sessions SET lifecycle=?,revision=revision+1,updated_at=? WHERE id=? AND tenant_id=? AND revision=?',
      params: [lifecycle, now.getTime(), sessionId, scope.tenantId, expectedRevision]
    }).then((result) =>
      result.outcome === 'ok'
        ? { outcome: 'updated' as const, session: result.session }
        : { outcome: 'revision_conflict' as const, session: result.session }
    );
  }

  private async revisionCas(
    scope: SessionTenantScope,
    sessionId: string,
    expectedRevision: number,
    now: Date,
    update: SessionSqlStatement
  ): Promise<
    | { outcome: 'ok'; session: SessionRecord }
    | { outcome: 'revision_conflict'; session: SessionRecord }
  > {
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const current = (
        await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
          sessionId,
          scope.tenantId
        ])
      ).rows[0];
      if (!current) throw new SessionError('session_not_found', `session ${sessionId} not found`);
      if (num(current['revision']) !== expectedRevision)
        return { outcome: 'revision_conflict' as const, session: mapSession(current) };
      await this.database.transaction([{ ...update, expectRows: 1 }]);
      const updated = (
        await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
          sessionId,
          scope.tenantId
        ])
      ).rows[0]!;
      return { outcome: 'ok' as const, session: mapSession(updated) };
    });
  }

  async bumpStopEpoch(
    scope: SessionTenantScope,
    sessionId: string,
    expectedStopEpoch: number,
    now: Date,
    dispatchPaused = false
  ): Promise<StopEpochOutcome> {
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const current = (
        await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
          sessionId,
          scope.tenantId
        ])
      ).rows[0];
      if (!current) throw new SessionError('session_not_found', `session ${sessionId} not found`);
      if (num(current['stop_epoch']) !== expectedStopEpoch)
        return { outcome: 'stop_epoch_conflict' as const, session: mapSession(current) };
      await this.database.transaction([
        {
          sql: `UPDATE sessions SET stop_epoch=stop_epoch+1,control_revision=control_revision+1,
            updated_at=?,dispatch_paused=? WHERE id=? AND tenant_id=? AND stop_epoch=?`,
          params: [
            now.getTime(),
            dispatchPaused ? 1 : 0,
            sessionId,
            scope.tenantId,
            expectedStopEpoch
          ],
          expectRows: 1
        }
      ]);
      const updated = (
        await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
          sessionId,
          scope.tenantId
        ])
      ).rows[0]!;
      return { outcome: 'bumped' as const, session: mapSession(updated) };
    });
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
    return this.database.coordinate(this.lockKey(input.tenantId, input.sessionId), async () => {
      const existing = (
        await this.database.query(
          `SELECT * FROM session_memberships WHERE session_id=? AND tenant_id=?
           AND principal_type=? AND principal_id=?`,
          [input.sessionId, input.tenantId, input.principalType, input.principalId]
        )
      ).rows[0];
      if (existing && text(existing['status']) !== 'removed')
        return { outcome: 'duplicate' as const, membership: mapMembership(existing) };
      const session = (
        await this.database.query('SELECT lifecycle FROM sessions WHERE id=? AND tenant_id=?', [
          input.sessionId,
          input.tenantId
        ])
      ).rows[0];
      if (!session) throw new SessionError('session_not_found', '会话不存在。');
      if (input.audit) {
        if (text(session['lifecycle']) !== 'open')
          throw new SessionError('session_not_writable', '会话不可写入。');
        await this.assertMembershipActor(input.sessionId, input.tenantId, input.audit);
      }
      const now = input.now.getTime();
      await this.database.transaction([
        {
          sql: `INSERT INTO session_memberships
            (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,
             history_from_input_seq,status,policy_revision,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,'active',0,?,?)
            ON CONFLICT(session_id,principal_type,principal_id) DO UPDATE SET
              role=excluded.role, history_grant=excluded.history_grant,
              history_from_input_seq=excluded.history_from_input_seq,
              status='active', policy_revision=session_memberships.policy_revision+1, updated_at=excluded.updated_at
            WHERE session_memberships.status='removed'`,
          params: [
            newEntityId(),
            input.sessionId,
            input.tenantId,
            input.principalType,
            input.principalId,
            input.role,
            input.historyGrant ? 1 : 0,
            input.historyFromInputSeq ?? null,
            now,
            now
          ]
        },
        {
          sql: 'UPDATE sessions SET policy_revision=policy_revision+1,updated_at=? WHERE id=? AND tenant_id=?',
          params: [now, input.sessionId, input.tenantId]
        }
      ]);
      const row = (
        await this.database.query(
          'SELECT * FROM session_memberships WHERE session_id=? AND tenant_id=? AND principal_type=? AND principal_id=?',
          [input.sessionId, input.tenantId, input.principalType, input.principalId]
        )
      ).rows[0]!;
      const membership = mapMembership(row);
      if (input.audit)
        await this.recordMembershipEvent(membership, 'invited', input.audit, input.now);
      return { outcome: 'added' as const, membership };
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
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const row = (
        await this.database.query(
          'SELECT * FROM session_memberships WHERE session_id=? AND tenant_id=? AND principal_type=? AND principal_id=?',
          [sessionId, scope.tenantId, principalType, principalId]
        )
      ).rows[0];
      if (!row || text(row['status']) === 'removed')
        return { outcome: 'member_not_found' as const };
      const target = mapMembership(row);
      if (audit)
        await this.assertMembershipActor(sessionId, scope.tenantId, audit, {
          type: principalType,
          id: principalId
        });
      if (target.role === 'owner' && target.status === 'active') {
        const owners = (
          await this.database.query(
            `SELECT COUNT(*) AS count FROM session_memberships
             WHERE session_id=? AND tenant_id=? AND role='owner' AND status='active'`,
            [sessionId, scope.tenantId]
          )
        ).rows[0];
        if (num(owners?.['count']) <= 1) return { outcome: 'last_owner' as const };
      }
      const stamp = now.getTime();
      await this.database.transaction([
        {
          sql: `UPDATE session_memberships SET status='removed',updated_at=?
            WHERE session_id=? AND tenant_id=? AND principal_type=? AND principal_id=?`,
          params: [stamp, sessionId, scope.tenantId, principalType, principalId]
        },
        {
          sql: 'UPDATE sessions SET policy_revision=policy_revision+1,updated_at=? WHERE id=? AND tenant_id=?',
          params: [stamp, sessionId, scope.tenantId]
        }
      ]);
      if (audit) await this.recordMembershipEvent(target, 'removed', audit, now);
      return { outcome: 'removed' as const };
    });
  }

  private async assertMembershipActor(
    sessionId: string,
    tenantId: string,
    audit: MembershipChangeAudit,
    target?: { type: PrincipalType; id: string }
  ): Promise<void> {
    const result = await this.database.query(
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
    member: SessionMembershipRecord,
    kind: 'invited' | 'removed',
    audit: MembershipChangeAudit,
    now: Date
  ): Promise<void> {
    // The seq allocation and the event insert must commit together: a lone
    // UPDATE+RETURNING would leave an event gap whenever insertion fails.
    const head = (
      await this.database.query(
        'SELECT next_event_seq,policy_revision FROM sessions WHERE id=? AND tenant_id=?',
        [member.sessionId, member.tenantId]
      )
    ).rows[0];
    if (!head) throw new SessionError('session_not_found', `session ${member.sessionId} not found`);
    const seq = num(head['next_event_seq']);
    const event = membershipEvent(member, kind, num(head['policy_revision']), audit, now);
    await this.database.transaction([
      {
        sql: `INSERT INTO session_events
          (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,actor_type,actor_id,type,audience,payload,occurred_at)
          VALUES (?,?,?,1,'session',?,?,?,?,?,'members',?,?)`,
        params: [
          member.sessionId,
          seq,
          event.eventId,
          member.sessionId,
          event.eventId,
          audit.actor.type,
          audit.actor.id,
          event.type,
          JSON.stringify(event.payload),
          now.getTime()
        ]
      },
      {
        sql: 'UPDATE sessions SET next_event_seq=? WHERE id=? AND tenant_id=? AND next_event_seq=?',
        params: [seq + 1, member.sessionId, member.tenantId, seq],
        expectRows: 1
      }
    ]);
  }

  async listMemberships(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<SessionMembershipRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM session_memberships WHERE session_id=? AND tenant_id=? ORDER BY created_at ASC',
      [sessionId, scope.tenantId]
    );
    return result.rows.map(mapMembership);
  }

  // ---- Run binding -------------------------------------------------------------------

  async bindRun(
    scope: SessionTenantScope,
    input: RunBindingInput,
    now: Date
  ): Promise<BindRunOutcome> {
    return this.database.coordinate(this.lockKey(scope.tenantId, input.sessionId), async () => {
      const session = (
        await this.database.query(
          'SELECT policy_revision,next_input_seq FROM sessions WHERE id=? AND tenant_id=?',
          [input.sessionId, scope.tenantId]
        )
      ).rows[0];
      if (!session)
        throw new SessionError('session_not_found', `session ${input.sessionId} not found`);
      const bound = await this.runs.bindSessionRun({
        tenantId: scope.tenantId,
        sessionId: input.sessionId,
        runId: input.runId,
        runRole: input.runRole,
        parentRunId: input.parentRunId ?? null,
        sealedStrategy: input.sealedStrategy ?? null,
        stopEpoch: input.stopEpoch ?? null,
        bindContext: {
          sessionId: input.sessionId,
          policyRevision: num(session['policy_revision']),
          digest: requireDefaultSessionsHash().sha256Hex(JSON.stringify([])),
          sourceInputSeq: num(session['next_input_seq']),
          sections: []
        },
        now
      });
      if (bound.outcome === 'run_not_found')
        throw new SessionError('run_not_bound', `run ${input.runId} not found in tenant`);
      if (bound.outcome === 'run_already_bound')
        throw new SessionError(
          'run_already_bound',
          `run ${input.runId} already bound to session ${bound.sessionId}`
        );
      if (bound.outcome === 'live_root_exists')
        return { outcome: 'live_root_exists' as const, runId: input.runId };
      await this.database.transaction([
        {
          sql: 'UPDATE sessions SET updated_at=? WHERE id=? AND tenant_id=?',
          params: [now.getTime(), input.sessionId, scope.tenantId]
        }
      ]);
      return { outcome: 'bound' as const, runId: input.runId };
    });
  }

  async setMainRun(
    scope: SessionTenantScope,
    sessionId: string,
    runId: string | null
  ): Promise<void> {
    await this.database.transaction([
      {
        sql: 'UPDATE sessions SET main_run_id=?,updated_at=? WHERE id=? AND tenant_id=?',
        params: [runId, Date.now(), sessionId, scope.tenantId]
      }
    ]);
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
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const head = (
        await this.database.query(
          'SELECT next_event_seq FROM sessions WHERE id=? AND tenant_id=?',
          [sessionId, scope.tenantId]
        )
      ).rows[0];
      if (!head) throw new SessionError('session_not_found', `session ${sessionId} not found`);
      const statements: SessionSqlStatement[] = [];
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
        const stored = (
          await this.database.query(
            'SELECT * FROM session_events WHERE session_id=? AND source_kind=? AND source_event_id=?',
            [sessionId, event.source.kind, event.source.eventId]
          )
        ).rows[0];
        if (stored) {
          const replay = mapEventRow(stored);
          assertProcessReplay(replay, event);
          accepted.set(key, replay);
          appended.push(replay);
          continue;
        }
        await processGuard.accept(event, async (itemId, version) => {
          const row = (
            await this.database.query(
              `SELECT * FROM session_events WHERE session_id=? AND item_id=?
             AND type='process.updated' AND json_type(payload, '$.processSource')='object'
             ${version ? "AND json_extract(payload, '$.processSource.generation')=? AND json_extract(payload, '$.processSource.revision')=?" : ''}
             ORDER BY seq ASC LIMIT 1`,
              [sessionId, itemId, ...(version ? [version.generation, version.revision] : [])]
            )
          ).rows[0];
          return row ? mapEventRow(row) : null;
        });
        const seq = nextSeq++;
        statements.push({
          sql: `INSERT INTO session_events
            (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,
             actor_type,actor_id,cause,type,item_id,item_revision,audience,payload,occurred_at)
            VALUES (?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?)`,
          params: [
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
            event.occurredAt.getTime()
          ]
        });
        const row = { ...event, sessionId, seq };
        accepted.set(key, row);
        appended.push(row);
      }
      if (nextSeq !== num(head['next_event_seq']))
        statements.push({
          sql: 'UPDATE sessions SET next_event_seq=?,updated_at=? WHERE id=? AND tenant_id=?',
          params: [nextSeq, Date.now(), sessionId, scope.tenantId]
        });
      if (statements.length) await this.database.transaction(statements);
      return appended;
    });
  }

  async listEvents(
    scope: SessionTenantScope,
    sessionId: string,
    options: { afterSeq?: number; limit?: number }
  ): Promise<{ events: SessionEventRow[]; lastSeq: number }> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const result = await this.database.query(
      'SELECT * FROM session_events WHERE session_id=? AND seq>? ORDER BY seq ASC LIMIT ?',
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
      await this.database.query(
        `SELECT * FROM session_events WHERE session_id=? AND item_id IN (${itemIds.map(() => '?').join(',')}) AND seq<=? ORDER BY seq`,
        [sessionId, ...itemIds, throughSeq]
      )
    ).rows;
    return rows.map(mapEventRow);
  }

  async eventHead(scope: SessionTenantScope, sessionId: string): Promise<number> {
    const row = (
      await this.database.query('SELECT next_event_seq FROM sessions WHERE id=? AND tenant_id=?', [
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
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      // `coordinate` is not reentrant, so a lost insert race is retried inline
      // rather than by calling back into this method.
      let existing = (
        await this.database.query(
          'SELECT * FROM session_items WHERE session_id=? AND tenant_id=? AND id=?',
          [sessionId, scope.tenantId, fold.itemId]
        )
      ).rows[0];
      if (!existing) {
        const item = foldProjectedItem(undefined, fold)!;
        await this.database.transaction([
          {
            sql: `INSERT INTO session_items
              (id,session_id,tenant_id,kind,parent_item_id,audience,revision,through_seq,payload,updated_at)
              VALUES (?,?,?,?,?,?,1,?,?,?)
              ON CONFLICT(session_id,id) DO NOTHING`,
            params: [
              fold.itemId,
              sessionId,
              scope.tenantId,
              fold.kind,
              fold.parentItemId,
              fold.audience,
              fold.throughSeq,
              JSON.stringify(item.payload),
              fold.now.getTime()
            ]
          }
        ]);
        existing = (
          await this.database.query(
            'SELECT * FROM session_items WHERE session_id=? AND tenant_id=? AND id=?',
            [sessionId, scope.tenantId, fold.itemId]
          )
        ).rows[0];
        if (
          existing &&
          num(existing['revision']) === 1 &&
          num(existing['through_seq']) === fold.throughSeq
        )
          return { folded: true, revision: 1 };
      }
      if (!existing) throw new Error('session_item_fold_lost');
      const item = foldProjectedItem(
        {
          throughSeq: num(existing['through_seq']),
          revision: num(existing['revision']),
          payload: (json(existing['payload']) ?? {}) as Record<string, unknown>
        },
        fold
      );
      if (!item) return { folded: false, revision: num(existing['revision']) };
      await this.database.transaction([
        {
          sql: `UPDATE session_items SET revision=revision+1,through_seq=?,kind=?,parent_item_id=?,
            audience=?,payload=?,updated_at=? WHERE session_id=? AND tenant_id=? AND id=?`,
          params: [
            fold.throughSeq,
            fold.kind,
            fold.parentItemId,
            fold.audience,
            JSON.stringify(item.payload),
            fold.now.getTime(),
            sessionId,
            scope.tenantId,
            fold.itemId
          ]
        }
      ]);
      return { folded: true, revision: num(existing['revision']) + 1 };
    });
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
      const result = await this.database.query(
        `SELECT * FROM session_items WHERE session_id=? AND tenant_id=?
         AND id IN (${batch.map(() => '?').join(',')}) ORDER BY id`,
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

  async listItems(
    scope: SessionTenantScope,
    sessionId: string,
    options?: {
      limit?: number;
      afterSeq?: number;
      beforeSeq?: number;
      actionableOnly?: boolean;
      attentionOnly?: boolean;
      compactedOnly?: boolean;
      itemIds?: readonly string[];
    }
  ): Promise<SessionItemView[]> {
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 1000);
    const params: SessionSqlValue[] = [
      sessionId,
      scope.tenantId,
      options?.afterSeq ?? -1,
      options?.beforeSeq ?? Number.MAX_SAFE_INTEGER
    ];
    let itemFilter = '';
    if (options?.itemIds && options.itemIds.length > 0) {
      itemFilter = ` AND id IN (${options.itemIds.map(() => '?').join(',')})`;
      params.push(...options.itemIds);
    }
    // Bound in SQL text order: compacted flag, then actionable flag, then limit.
    params.push(options?.compactedOnly ? 1 : 0, options?.actionableOnly ? 1 : 0, limit);
    const result = await this.database.query(
      `SELECT * FROM session_items
       WHERE session_id=? AND tenant_id=? AND through_seq>? AND through_seq<?
         AND ${SQLITE_SESSION_RECOVERY_FILTER}
         ${itemFilter}
         AND (NOT ? OR json_extract(payload,'$.compacted')='true')
         AND (NOT ? OR (kind='question' AND json_extract(payload,'$.status')='open')
           OR (kind='call' AND json_extract(payload,'$.approval.status')='pending'))
         ${options?.attentionOnly ? `AND ${attentionSql('sqlite', 'session_items')}` : ''}
       ORDER BY through_seq ${options?.beforeSeq === undefined ? 'ASC' : 'DESC'}
       LIMIT ?`,
      params
    );
    const rows = result.rows;
    const questionAnswers = await this.answerItemIds(
      scope,
      sessionId,
      rows.map((row) => text(row['id']))
    );
    return rows.map((row) => {
      const payload = (json(row['payload']) as Record<string, unknown> | null) ?? {};
      const itemId = text(row['id']);
      const inputId = itemId.startsWith('input:') ? itemId.slice(6) : undefined;
      const origin =
        text(row['kind']) === 'user_message' &&
        questionAnswers.has(String(payload['inputId'] ?? inputId))
          ? 'question-answer'
          : undefined;
      return mapItemRow(row, origin ? { ...payload, origin } : payload);
    });
  }

  /** One stable timeline question item per input answered through a question. */
  private async answerItemIds(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[]
  ): Promise<Set<string>> {
    if (itemIds.length === 0) return new Set();
    const table = await this.database.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='session_questions'"
    );
    if (!table.rows[0]) return new Set();
    const inputs = itemIds
      .map((id) => (id.startsWith('input:') ? id.slice(6) : null))
      .filter((id): id is string => id !== null);
    if (inputs.length === 0) return new Set();
    const result = await this.database.query(
      `SELECT follow_up_input_id FROM session_questions
       WHERE session_id=? AND tenant_id=? AND follow_up_input_id IN (${inputs.map(() => '?').join(',')})`,
      [sessionId, scope.tenantId, ...inputs]
    );
    return new Set(result.rows.map((row) => text(row['follow_up_input_id'])));
  }

  async projectionOffset(
    scope: SessionTenantScope,
    sessionId: string,
    kind: string
  ): Promise<number> {
    const row = (
      await this.database.query(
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
    await this.database.transaction([
      {
        sql: `INSERT INTO session_projection_offsets
          (session_id,source_kind,source_event_id,projection_kind,durable_offset,updated_at)
          SELECT ?, 'session','log',?,?,?
          WHERE EXISTS (SELECT 1 FROM sessions WHERE id=? AND tenant_id=?)
          ON CONFLICT(session_id,source_kind,source_event_id,projection_kind) DO UPDATE SET
            durable_offset=MAX(session_projection_offsets.durable_offset,excluded.durable_offset),
            updated_at=excluded.updated_at`,
        params: [sessionId, kind, throughSeq, now.getTime(), sessionId, scope.tenantId]
      }
    ]);
  }

  async reconcileItemProjection(
    scope: SessionTenantScope,
    sessionId: string,
    snapshot: ItemProjectionSnapshot
  ) {
    // Stage on this connection in bounded requests. Only the final transaction touches live sources.
    return this.database.coordinate('session-item-rebuild', async () => {
      await this.database.query(
        'CREATE TEMP TABLE session_item_replay(id TEXT PRIMARY KEY, data TEXT NOT NULL)'
      );
      try {
        for (const row of snapshot.items) {
          await this.database.query('INSERT INTO temp.session_item_replay VALUES(?,?)', [
            row.itemId,
            JSON.stringify(row)
          ]);
        }
        return await this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
          try {
            await this.database.transaction([
              {
                sql: 'SELECT 1 FROM sessions WHERE id=? AND tenant_id=? AND next_event_seq=?',
                params: [sessionId, scope.tenantId, snapshot.nextEventSeq],
                expectRows: 1
              },
              {
                sql: `INSERT INTO session_items(id,session_id,tenant_id,kind,parent_item_id,audience,revision,through_seq,payload,updated_at)
                SELECT id,?,?,data->>'kind',data->>'parentItemId',data->>'audience',data->>'revision',data->>'throughSeq',data->'payload',?
                FROM temp.session_item_replay WHERE true ${reconcileItemConflict}`,
                params: [sessionId, scope.tenantId, snapshot.now.getTime()]
              },
              {
                sql: 'DELETE FROM session_items WHERE session_id=? AND tenant_id=? AND id NOT IN (SELECT id FROM temp.session_item_replay)',
                params: [sessionId, scope.tenantId]
              },
              {
                sql: `INSERT INTO session_projection_offsets(session_id,source_kind,source_event_id,projection_kind,durable_offset,updated_at)
                VALUES(?,'session','log',?,?,?) ON CONFLICT(session_id,source_kind,source_event_id,projection_kind)
                DO UPDATE SET durable_offset=excluded.durable_offset,updated_at=excluded.updated_at`,
                params: [sessionId, ITEM_PROJECTION_KIND, snapshot.through, snapshot.now.getTime()]
              }
            ]);
            return true;
          } catch (error) {
            if (error instanceof Error && error.message === 'sqlite_compare_and_swap_failed') {
              const head = await this.getSession(scope, sessionId);
              if (head?.nextEventSeq !== snapshot.nextEventSeq) return false;
            }
            throw error;
          }
        });
      } finally {
        await this.database.query('DROP TABLE temp.session_item_replay');
      }
    });
  }

  async resetItemProjection(scope: SessionTenantScope, sessionId: string): Promise<void> {
    await this.database.transaction([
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
    return this.database.coordinate(`session-goal:${input.goalId}`, async () => {
      const prior = (
        await this.database.query('SELECT * FROM session_goals WHERE id=?', [input.goalId])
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
      const statements: SessionSqlStatement[] = [];
      if (input.creationToken) {
        const principalId = input.authorization?.principalId;
        if (!principalId) throw new SessionError('draft_expired', '目标创建凭据已失效。');
        const credential = await this.database.query(
          `SELECT 1 FROM session_drafts WHERE tenant_id=? AND actor_id=? AND submission_token=?
           AND consumed_at IS NULL AND expires_at>?`,
          [scope.tenantId, principalId, input.creationToken, input.now.getTime()]
        );
        if (!credential.rows[0]) throw new SessionError('draft_expired', '目标创建凭据已失效。');
        statements.push({
          sql: 'UPDATE session_drafts SET consumed_at=? WHERE tenant_id=? AND actor_id=? AND submission_token=?',
          params: [input.now.getTime(), scope.tenantId, principalId, input.creationToken]
        });
      }
      const session = (
        await this.database.query('SELECT * FROM sessions WHERE id=? AND tenant_id=?', [
          sessionId,
          scope.tenantId
        ])
      ).rows[0];
      if (!session) throw new SessionError('session_not_found', '会话不存在。');
      if (input.authorization) {
        const members = (
          await this.database.query(
            'SELECT * FROM session_memberships WHERE session_id=? AND tenant_id=?',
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
      statements.push({
        sql: `INSERT INTO session_goals
          (id,session_id,tenant_id,revision,objective,status,next_wake,stop_epoch,quota,continuation_policy,created_at,updated_at,"authorization")
          VALUES (?,?,?,0,?,'active',?,?,?,?,?,?,?)`,
        params: [
          input.goalId,
          sessionId,
          scope.tenantId,
          input.objective,
          input.nextWake?.getTime() ?? null,
          input.stopEpoch,
          input.quota == null ? null : JSON.stringify(input.quota),
          input.continuationPolicy == null ? null : JSON.stringify(input.continuationPolicy),
          input.now.getTime(),
          input.now.getTime(),
          input.authorization == null ? null : JSON.stringify(input.authorization)
        ]
      });
      await this.database.transaction(statements);
      const row = (
        await this.database.query('SELECT * FROM session_goals WHERE id=?', [input.goalId])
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
    return this.database.coordinate(this.lockKey(scope.tenantId, sessionId), async () => {
      const current = (
        await this.database.query(
          'SELECT * FROM session_goals WHERE id=? AND session_id=? AND tenant_id=?',
          [goalId, sessionId, scope.tenantId]
        )
      ).rows[0];
      if (!current) throw new SessionError('goal_not_found', `goal ${goalId} not found`);
      if (num(current['revision']) !== patch.expectedRevision)
        throw new SessionError(
          'goal_revision_conflict',
          `goal ${goalId} moved from revision ${patch.expectedRevision} to ${num(current['revision'])}`
        );
      const sets = ['revision=revision+1', 'updated_at=?'];
      const params: SessionSqlValue[] = [patch.now.getTime()];
      if (patch.status !== undefined) {
        sets.push('status=?');
        params.push(patch.status);
      }
      if (patch.authorization !== undefined) {
        sets.push('authorization=?');
        params.push(JSON.stringify(patch.authorization));
      }
      if (patch.nextWake !== undefined) {
        sets.push('next_wake=?');
        params.push(patch.nextWake?.getTime() ?? null);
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
      params.push(goalId, sessionId, scope.tenantId, patch.expectedRevision);
      const fence = patch.sessionFence;
      const condition = fence
        ? " AND EXISTS (SELECT 1 FROM sessions s WHERE s.id=session_goals.session_id AND s.tenant_id=session_goals.tenant_id AND s.lifecycle='open' AND s.dispatch_paused=0 AND s.policy_revision=? AND s.control_revision=? AND s.stop_epoch=? AND s.next_input_seq=?)"
        : '';
      if (fence)
        params.push(
          fence.policyRevision,
          fence.controlRevision,
          fence.stopEpoch,
          fence.nextInputSeq
        );
      const statements: SessionSqlStatement[] = [
        {
          sql: `UPDATE session_goals SET ${sets.join(',')} WHERE id=? AND session_id=? AND tenant_id=? AND revision=?${condition}`,
          params,
          expectRows: 1
        }
      ];
      const sessionHead = (
        await this.database.query(
          'SELECT next_event_seq FROM sessions WHERE id=? AND tenant_id=?',
          [sessionId, scope.tenantId]
        )
      ).rows[0];
      if (!sessionHead)
        throw new SessionError('session_not_found', `session ${sessionId} not found`);
      let nextSeq = num(sessionHead['next_event_seq']);
      for (const event of [...(patch.event ? [patch.event] : []), ...(patch.events ?? [])]) {
        const existing = await this.database.query(
          'SELECT 1 FROM session_events WHERE session_id=? AND source_kind=? AND source_event_id=?',
          [sessionId, event.source.kind, event.source.eventId]
        );
        if (existing.rows[0]) continue;
        const seq = nextSeq++;
        statements.push({
          sql: `INSERT INTO session_events
            (session_id,seq,event_id,schema_version,source_kind,source_id,source_event_id,
             actor_type,actor_id,type,item_id,audience,payload,occurred_at)
            VALUES (?,?,?,1,?,?,?,?,?,?,?,?,?,?)`,
          params: [
            sessionId,
            seq,
            event.eventId,
            event.source.kind,
            event.source.id,
            event.source.eventId,
            event.actor.type,
            event.actor.id,
            event.type,
            event.itemId ?? null,
            event.audience ?? 'members',
            JSON.stringify(event.payload ?? null),
            event.occurredAt.getTime()
          ]
        });
      }
      if (nextSeq !== num(sessionHead['next_event_seq'])) {
        statements.push({
          sql: 'UPDATE sessions SET next_event_seq=?,updated_at=? WHERE id=? AND tenant_id=?',
          params: [nextSeq, patch.now.getTime(), sessionId, scope.tenantId]
        });
      }
      await this.database.transaction(statements);
      const updated = (
        await this.database.query('SELECT * FROM session_goals WHERE id=?', [goalId])
      ).rows[0]!;
      return mapGoalRow(updated);
    });
  }

  async getGoal(
    scope: SessionTenantScope,
    sessionId: string,
    goalId: string
  ): Promise<SessionGoalRecord | null> {
    const row = (
      await this.database.query(
        'SELECT * FROM session_goals WHERE id=? AND session_id=? AND tenant_id=?',
        [goalId, sessionId, scope.tenantId]
      )
    ).rows[0];
    return row ? mapGoalRow(row) : null;
  }

  async listGoals(scope: SessionTenantScope, sessionId: string): Promise<SessionGoalRecord[]> {
    const result = await this.database.query(
      'SELECT * FROM session_goals WHERE session_id=? AND tenant_id=? ORDER BY created_at ASC',
      [sessionId, scope.tenantId]
    );
    return result.rows.map(mapGoalRow);
  }

  async listDueGoals(
    now: Date,
    limit: number
  ): Promise<Array<{ tenantId: string; sessionId: string; goal: SessionGoalRecord }>> {
    const result = await this.database.query(
      `SELECT * FROM session_goals
       WHERE status='active' AND next_wake IS NOT NULL AND next_wake<=?
       ORDER BY next_wake ASC LIMIT ?`,
      [now.getTime(), limit]
    );
    return result.rows.map((row) => ({
      tenantId: text(row['tenant_id']),
      sessionId: text(row['session_id']),
      goal: mapGoalRow(row)
    }));
  }
}
