import { applyDomainMigrations, sqliteEngine } from '@keeco/storage/driver';
import { sqliteSessionProjects } from './projects-sqlite.js';
import { SqlSessionStore } from './session-store.js';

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
  migrate(
    domain: string,
    version: number,
    statements: SessionSqlStatement[],
    options?: { rebuild?: boolean }
  ): Promise<void>;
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

const ISO_TIMESTAMP_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  sessions: ['created_at', 'updated_at'],
  session_aliases: ['created_at'],
  session_memberships: ['created_at', 'updated_at'],
  session_drafts: ['consumed_at', 'created_at', 'expires_at'],
  session_submissions: ['created_at'],
  session_controls: ['created_at', 'settled_at'],
  session_inputs: ['created_at', 'updated_at'],
  session_events: ['occurred_at'],
  session_items: ['updated_at'],
  session_projection_offsets: ['updated_at'],
  session_goals: ['next_wake', 'created_at', 'updated_at'],
  session_questions: ['answered_at', 'answer_recovery_after', 'created_at'],
  session_delegations: ['created_at', 'updated_at'],
  session_delegation_resources: ['released_at']
};
const ISO_TIMESTAMP_TABLES = Object.keys(ISO_TIMESTAMP_COLUMNS);
const isoFromEpochMs = (column: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ', ${column}/1000.0, 'unixepoch')`;

/**
 * Rebuilds every Session table with ISO-8601 TEXT timestamps. Other domains add
 * columns, indexes and triggers to these tables after this domain's earlier
 * steps, so the step is generated from the database's own schema: every column,
 * index and trigger present now is kept. A schema that changes before the step
 * commits fails the step.
 */
async function isoTimestampRebuild(
  database: SessionSqliteDatabase
): Promise<SessionSqlStatement[]> {
  const marks = ISO_TIMESTAMP_TABLES.map(() => '?').join(',');
  const fingerprint = `SELECT group_concat(type||' '||name||' '||COALESCE(sql,''), char(10)) AS schema
    FROM (SELECT type,name,sql FROM sqlite_master WHERE tbl_name IN (${marks}) ORDER BY type,name)`;
  const schema = (await database.query(fingerprint, ISO_TIMESTAMP_TABLES)).rows[0]?.['schema'];
  const statements: SessionSqlStatement[] = [
    {
      sql: `SELECT 1 FROM (${fingerprint}) WHERE schema=?`,
      params: [...ISO_TIMESTAMP_TABLES, schema ?? null],
      expectRows: 1
    }
  ];
  for (const [table, timestamps] of Object.entries(ISO_TIMESTAMP_COLUMNS)) {
    const replacement = `${table}_iso_rebuild`;
    const objects = (
      await database.query(
        `SELECT type,sql FROM sqlite_master WHERE tbl_name=? AND sql IS NOT NULL
          ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name`,
        [table]
      )
    ).rows;
    let definition = String(objects.find((row) => row['type'] === 'table')?.['sql'] ?? '');
    const renamed = definition.replace(
      /^CREATE TABLE\s+"?\w+"?\s*\(/,
      `CREATE TABLE ${replacement} (`
    );
    if (renamed === definition) throw new Error(`session_timestamp_rebuild_unreadable:${table}`);
    definition = renamed;
    for (const column of timestamps) {
      const declaration = new RegExp(`([(,]\\s*)${column}\\s+INTEGER\\b`, 'g');
      if ((definition.match(declaration) ?? []).length !== 1)
        throw new Error(`session_timestamp_rebuild_unreadable:${table}.${column}`);
      definition = definition.replace(declaration, `$1${column} TEXT`);
    }
    const columns = (
      await database.query('SELECT name FROM pragma_table_info(?) ORDER BY cid', [table])
    ).rows.map((row) => String(row['name']));
    const quoted = columns.map((column) => `"${column}"`).join(',');
    const copied = columns
      .map((column) =>
        timestamps.includes(column)
          ? `CASE WHEN typeof("${column}") IN ('integer','real') THEN ${isoFromEpochMs(`"${column}"`)} ELSE "${column}" END`
          : `"${column}"`
      )
      .join(',');
    statements.push(
      { sql: definition },
      { sql: `INSERT INTO ${replacement} (${quoted}) SELECT ${copied} FROM ${table}` },
      { sql: `DROP TABLE ${table}` },
      { sql: `ALTER TABLE ${replacement} RENAME TO ${table}` },
      ...objects
        .filter((row) => row['type'] === 'index' || row['type'] === 'trigger')
        .map((row) => ({ sql: String(row['sql']) }))
    );
  }
  return statements;
}

const jsonText = (document: string, path: string) =>
  `CASE WHEN json_valid(${document}) THEN CASE WHEN json_type(${document}, '${path}') = 'text'
    THEN json_extract(${document}, '${path}') END END`;
const jsonScalar = (document: string, path: string) =>
  `CASE WHEN json_valid(${document}) THEN CAST(json_extract(${document}, '${path}') AS TEXT) END`;
const safeInteger = (document: string, path: string) =>
  `CASE WHEN json_valid(${document}) THEN CASE WHEN json_type(${document}, '${path}') = 'integer'
    AND json_extract(${document}, '${path}') BETWEEN -9007199254740991 AND 9007199254740991
    THEN json_extract(${document}, '${path}') END END`;
const jsonTest = (document: string, test: string) =>
  `CASE WHEN json_valid(${document}) THEN COALESCE(${test}, 0) ELSE 0 END`;
const generated = (table: string, column: string, type: string, expression: string) => ({
  sql: `ALTER TABLE ${table} ADD COLUMN ${column} ${type} GENERATED ALWAYS AS (${expression}) VIRTUAL`
});

/** The columns the session store filters on, derived from the JSON they mirror (PostgreSQL 0800). */
const SESSION_CORE_COLUMNS: SessionSqlStatement[] = [
  { sql: 'ALTER TABLE sessions ADD COLUMN execution_scope TEXT' },
  { sql: 'ALTER TABLE sessions ADD COLUMN authoring_agent_id TEXT' },
  { sql: 'ALTER TABLE sessions ADD COLUMN authoring_draft_version INTEGER' },
  generated(
    'sessions',
    'fork_source_session_id',
    'TEXT',
    jsonText('fork_origin', '$.sourceSessionId')
  ),
  { sql: 'CREATE INDEX sessions_fork_source_idx ON sessions(tenant_id, fork_source_session_id)' },
  { sql: 'ALTER TABLE session_goals ADD COLUMN execution_scope TEXT' },
  generated(
    'session_inputs',
    'debug_agent_id',
    'TEXT',
    jsonScalar('authority_ceiling', '$.executionBinding.agentDebug.agentId')
  ),
  generated(
    'session_inputs',
    'debug_user_id',
    'TEXT',
    `CASE WHEN ${jsonScalar('authority_ceiling', '$.executionBinding.principal.subject.kind')} = 'user'
      THEN ${jsonScalar('authority_ceiling', '$.executionBinding.principal.subject.id')} END`
  ),
  generated('session_inputs', 'claimed_by_run', 'TEXT', jsonScalar('claim', '$.claimedByRun')),
  generated('session_inputs', 'adopted_by_run', 'TEXT', jsonScalar('claim', '$.adoptedByRun')),
  generated(
    'session_inputs',
    'continuation_run_id',
    'TEXT',
    jsonScalar('authority_ceiling', '$.continuationRunId')
  ),
  generated(
    'session_inputs',
    'discussion_review_input_id',
    'TEXT',
    jsonScalar('authority_ceiling', '$.discussionReview.inputId')
  ),
  generated(
    'session_events',
    'process_sourced',
    'INTEGER',
    jsonTest('payload', "json_type(payload, '$.processSource') = 'object'")
  ),
  generated(
    'session_events',
    'process_generation',
    'INTEGER',
    safeInteger('payload', '$.processSource.generation')
  ),
  generated(
    'session_events',
    'process_revision',
    'INTEGER',
    safeInteger('payload', '$.processSource.revision')
  ),
  generated(
    'session_events',
    'has_decision',
    'INTEGER',
    jsonTest('payload', "json_type(payload, '$.decision') <> 'null'")
  ),
  generated('session_items', 'first_seq', 'INTEGER', safeInteger('payload', '$.firstSeq')),
  generated('session_items', 'input_seq', 'INTEGER', safeInteger('payload', '$.inputSeq')),
  generated(
    'session_items',
    'answering_input_seq',
    'INTEGER',
    safeInteger('payload', '$.answeringInputSeq')
  ),
  generated(
    'session_items',
    'source_input_seq',
    'INTEGER',
    safeInteger('payload', '$.sourceInputSeq')
  ),
  generated(
    'session_items',
    'compacted',
    'INTEGER',
    jsonTest(
      'payload',
      `json_type(payload, '$.compacted') = 'true' OR (json_type(payload, '$.compacted') = 'text'
        AND json_extract(payload, '$.compacted') = 'true')`
    )
  ),
  generated('session_items', 'item_status', 'TEXT', jsonText('payload', '$.status')),
  generated('session_items', 'approval_status', 'TEXT', jsonText('payload', '$.approval.status')),
  generated(
    'session_items',
    'plugin_state',
    'TEXT',
    jsonText('payload', '$.pluginLifecycle.state')
  ),
  generated(
    'session_items',
    'needs_attention',
    'INTEGER',
    jsonTest(
      'payload',
      `(kind = 'question' AND COALESCE(${jsonScalar('payload', '$.answered')}, '') NOT IN ('true', '1')
        AND COALESCE(${jsonScalar('payload', '$.status')}, '') NOT IN
          ('answered', 'resolved', 'cancelled', 'canceled', 'expired'))
      OR (kind = 'call' AND ${jsonScalar('payload', '$.approval.status')} = 'pending')
      OR (${jsonScalar('payload', '$.decision.providerKind')} = 'human'
        AND ${jsonScalar('payload', '$.decision.point')} = 'agent.failure.recover'
        AND ${jsonScalar('payload', '$.decision.status')} IN ('pending', 'answered'))`
    )
  )
];

/** The columns session admission counts and joins on (PostgreSQL 1010). */
const SESSION_ADMISSION_COLUMNS: SessionSqlStatement[] = [
  generated(
    'session_inputs',
    'quota_owner',
    'TEXT',
    `CASE WHEN actor_type = 'service'
      THEN COALESCE(NULLIF(${jsonText('authority_ceiling', '$.onBehalfOf.userId')}, ''), tenant_id)
      ELSE actor_id END`
  ),
  generated('session_inputs', 'answer_question_id', 'TEXT', jsonScalar('content', '$.questionId')),
  { sql: 'ALTER TABLE session_inputs ADD COLUMN content_bytes INTEGER' },
  { sql: 'UPDATE session_inputs SET content_bytes = length(CAST(content AS BLOB))' },
  generated('session_events', 'delegation_id', 'TEXT', jsonScalar('payload', '$.delegationId'))
];

/** Creates or upgrades the Session tables on a SQLite host. */
export async function migrateSqliteSessions(database: SessionSqliteDatabase): Promise<void> {
  await database.coordinate('sessions:initialize', async () => {
    // Recheck the recorded step's checksum on restart. Always submit the latest
    // step so the driver can reject a database created by a newer runtime.
    const recorded = await database.query(
      'SELECT version FROM keeco_schema_versions WHERE domain=?',
      ['sessions']
    );
    const version = Number(recorded.rows[0]?.['version'] ?? 0);
    if (version <= 1)
      await database.migrate('sessions', 1, [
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
    // declared across domains, only the shared column contract (ISO-8601 TEXT
    // timestamps, as in agent_runs). Order: A02's owner
    // applies `sessions` v1 then v2 at boot before any admission, recovery or
    // Run submit reads these tables; every reader still probes table existence
    // and treats absence as "no such durable fact", never as "assume provided".
    if (version <= 2)
      await database.migrate('sessions', 2, [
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
      await database.migrate('sessions', 3, [
        {
          sql: 'ALTER TABLE session_goals ADD COLUMN attention TEXT CHECK (attention IS NULL OR json_valid(attention))'
        }
      ]);
    if (version <= 4)
      await database.migrate('sessions', 4, [
        {
          sql: 'ALTER TABLE session_goals ADD COLUMN completion TEXT CHECK (completion IS NULL OR json_valid(completion))'
        }
      ]);
    // Index pending question history using the original migration statement.
    if (version <= 4)
      await database.migrate('sessions', 5, [
        {
          sql: `CREATE INDEX IF NOT EXISTS session_questions_companion_pending_idx
          ON session_questions (tenant_id, session_id, question_id)
          WHERE status='asked' AND asked_by_run IS NOT NULL`
        }
      ]);
    // v6 (migration 0422): a queued message can take a position ahead of its
    // sequence, when the user sends it now or moves it by hand. Verify v6
    // checksum when upgrading from <= v6 before advancing to v7.
    if (version <= 6)
      await database.migrate('sessions', 6, [
        { sql: 'ALTER TABLE session_inputs ADD COLUMN queue_position INTEGER' }
      ]);
    if (version <= 7)
      await database.migrate('sessions', 7, [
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
    // Stop goals whose authorization was the retired companion policy. There is
    // no reason column; the policy object stays in authorization as the record.
    if (version <= 8)
      await database.migrate('sessions', 8, [
        {
          sql: `UPDATE session_goals
            SET status='stopped', next_wake=NULL, attention=NULL, revision=revision+1,
                updated_at=CAST(strftime('%s','now') AS INTEGER) * 1000
            WHERE status IN ('active','paused')
              AND json_valid(authorization)
              AND json_type(authorization, '$.companionPolicy') IS NOT NULL
              AND json_type(authorization, '$.companionPolicy') != 'null'`
        }
      ]);
    // Preserve the input and its authorization evidence while removing it from delivery.
    if (version <= 9)
      await database.migrate('sessions', 9, [
        {
          sql: `UPDATE session_inputs
            SET status='rejected', blocked_reason='companion_policy_retired',
                updated_at=CAST(strftime('%s','now') AS INTEGER) * 1000
            WHERE kind<>'context' AND status IN ('queued','accepted','attached')
              AND json_type(CASE WHEN json_valid(authority_ceiling) THEN authority_ceiling END,
                            '$.companionPolicy')='object'`
        }
      ]);
    // Early automatic greetings did not carry a companion policy stamp.
    if (version <= 10)
      await database.migrate('sessions', 10, [
        {
          sql: `UPDATE session_inputs
            SET status='rejected', blocked_reason='companion_greeting_retired',
                updated_at=CAST(strftime('%s','now') AS INTEGER) * 1000
            WHERE actor_type='service' AND kind<>'context'
              AND status IN ('queued','accepted','attached')
              AND json_extract(CASE WHEN json_valid(authority_ceiling) THEN authority_ceiling END,
                               '$.trigger')='companion-greeting'`
        }
      ]);
    // Hosts with the Run ledger use the existing Session execution fence to
    // invalidate old bindings while keeping their inputs, results and receipts.
    const runLedger = await database.query(
      "SELECT 1 FROM keeco_schema_versions WHERE domain='agent-runtime'"
    );
    if (runLedger.rows.length)
      await applyDomainMigrations(database, 'session-companion-run-retirement', [
        {
          version: 1,
          statements: [
            {
              sql: `UPDATE agent_runs AS r
              SET session_stop_epoch=NULL
              WHERE r.session_stop_epoch IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM session_inputs i
                  WHERE i.session_id=r.session_id AND i.tenant_id=r.tenant_id
                    AND i.input_seq=CASE WHEN json_valid(r.input) THEN COALESCE(
                      json_extract(r.input, '$.sessionContext.answeringInputSeq'),
                      json_extract(r.input, '$.sessionContext.sourceInputSeq')
                    ) END
                    AND json_type(CASE WHEN json_valid(i.authority_ceiling) THEN i.authority_ceiling END,
                                  '$.companionPolicy')='object'
                )`
            }
          ]
        },
        {
          version: 2,
          statements: [
            {
              sql: `UPDATE agent_runs AS r
                  SET session_stop_epoch=NULL
                  WHERE r.session_stop_epoch IS NOT NULL
                    AND EXISTS (
                      SELECT 1 FROM session_inputs i
                      WHERE i.session_id=r.session_id AND i.tenant_id=r.tenant_id
                        AND i.actor_type='service'
                        AND i.input_seq=CASE WHEN json_valid(r.input) THEN COALESCE(
                          json_extract(r.input, '$.sessionContext.answeringInputSeq'),
                          json_extract(r.input, '$.sessionContext.sourceInputSeq')
                        ) END
                        AND json_extract(CASE WHEN json_valid(i.authority_ceiling) THEN i.authority_ceiling END,
                                         '$.trigger')='companion-greeting'
                    )`
            }
          ]
        },
        {
          version: 3,
          statements: [
            {
              sql: `UPDATE agent_runs AS r
                  SET session_stop_epoch=NULL
                  WHERE r.session_stop_epoch IS NOT NULL AND EXISTS (
                    SELECT 1 FROM session_delegations d
                    WHERE d.tenant_id=r.tenant_id AND d.session_id=r.session_id
                      AND (d.child_run_id=r.id OR (d.child_run_id IS NULL
                        AND d.parent_run_id=r.parent_run_id
                        AND r.idempotency_key='delegation:' || d.id))
                      AND json_type(CASE WHEN json_valid(d.authority_ceiling) THEN d.authority_ceiling END,
                                    '$.companionPolicy')='object'
                  )`
            },
            {
              sql: `UPDATE session_delegations
                  SET state='canceled', updated_at=CAST(strftime('%s','now') AS INTEGER) * 1000
                  WHERE state IN ('pending','dispatched','waiting_question','awaiting_resolution')
                    AND json_type(CASE WHEN json_valid(authority_ceiling) THEN authority_ceiling END,
                                  '$.companionPolicy')='object'`
            },
            {
              sql: `UPDATE session_delegation_resources AS r
                  SET released_at=CAST(strftime('%s','now') AS INTEGER) * 1000
                  WHERE r.released_at IS NULL AND EXISTS (
                    SELECT 1 FROM session_delegations d
                    WHERE d.id=r.delegation_id AND d.tenant_id=r.tenant_id AND d.session_id=r.session_id
                      AND d.state='canceled'
                      AND json_type(CASE WHEN json_valid(d.authority_ceiling) THEN d.authority_ceiling END,
                                    '$.companionPolicy')='object'
                  )`
            }
          ]
        },
        {
          // Step 3 stamps epoch milliseconds, also into tables already holding ISO text.
          version: 4,
          statements: [
            {
              sql: `UPDATE session_delegations
                  SET updated_at=${isoFromEpochMs('CAST(updated_at AS INTEGER)')}
                  WHERE updated_at NOT LIKE '%T%'`
            },
            {
              sql: `UPDATE session_delegation_resources
                  SET released_at=${isoFromEpochMs('CAST(released_at AS INTEGER)')}
                  WHERE released_at NOT LIKE '%T%'`
            }
          ]
        }
      ]);
    await database.migrate('session-import-origin', 1, [
      {
        sql: 'ALTER TABLE sessions ADD COLUMN import_origin TEXT CHECK (import_origin IS NULL OR json_valid(import_origin))'
      }
    ]);
    await database.migrate('session-external-history', 1, [
      { sql: 'ALTER TABLE sessions ADD COLUMN external_history INTEGER NOT NULL DEFAULT 0' }
    ]);
    // Step 11 depends on the database it rebuilds, so step 12 is the fixed latest step.
    if (version < 11)
      await database.migrate('sessions', 11, await isoTimestampRebuild(database), {
        rebuild: true
      });
    if (version <= 12)
      await database.migrate('sessions', 12, [
        {
          sql: `SELECT 1 WHERE NOT EXISTS (${ISO_TIMESTAMP_TABLES.map(
            (table) =>
              `SELECT 1 FROM pragma_table_info('${table}') WHERE name IN (${ISO_TIMESTAMP_COLUMNS[
                table
              ]!.map((column) => `'${column}'`).join(',')}) AND type<>'TEXT'`
          ).join(' UNION ALL ')})`,
          expectRows: 1
        }
      ]);
    if (version <= 13) await database.migrate('sessions', 13, SESSION_CORE_COLUMNS);
    if (version <= 14) await database.migrate('sessions', 14, SESSION_ADMISSION_COLUMNS);
    // The advance scan reads these columns for every input; in the row they sit behind its content.
    if (version <= 15)
      await database.migrate('sessions', 15, [
        {
          sql: 'CREATE INDEX IF NOT EXISTS session_inputs_advance_idx ON session_inputs(session_id,tenant_id,status,queue_position,claim)'
        }
      ]);
    if (version <= 16)
      await database.migrate('sessions', 16, [
        generated(
          'session_items',
          'project_file_receipt',
          'INTEGER',
          jsonTest(
            'payload',
            "kind = 'call' AND json_extract(payload, '$.status') = 'succeeded' AND json_extract(payload, '$.tool') IN ('project.files.write','project.files.edit')"
          )
        ),
        {
          sql: 'CREATE INDEX session_project_file_receipt_idx ON session_items(tenant_id,session_id,through_seq) WHERE project_file_receipt'
        }
      ]);
    if (version <= 17)
      await database.migrate('sessions', 17, [
        { sql: 'DROP INDEX session_project_file_receipt_idx' },
        generated(
          'session_items',
          'workspace_file_receipt',
          'INTEGER',
          jsonTest(
            'payload',
            "kind = 'call' AND json_extract(payload, '$.status') = 'succeeded' AND json_extract(payload, '$.tool') IN ('workspace.files.write','workspace.files.edit','project.files.write','project.files.edit')"
          )
        ),
        {
          sql: 'CREATE INDEX session_workspace_file_receipt_idx ON session_items(tenant_id,session_id,through_seq) WHERE workspace_file_receipt'
        }
      ]);
    await database.migrate('sessions', 18, [
      { sql: 'ALTER TABLE session_items DROP COLUMN needs_attention' },
      generated(
        'session_items',
        'needs_attention',
        'INTEGER',
        jsonTest(
          'payload',
          `(kind = 'question' AND COALESCE(${jsonScalar('payload', '$.answered')}, '') NOT IN ('true', '1')
        AND COALESCE(${jsonScalar('payload', '$.status')}, '') NOT IN
          ('answered', 'resolved', 'cancelled', 'canceled', 'expired'))
      OR (kind = 'call' AND ${jsonScalar('payload', '$.approval.status')} = 'pending')`
        )
      )
    ]);
  });
}

/** A SQLite host creates this schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteSessionStore(
  database: SessionSqliteDatabase & Parameters<typeof sqliteEngine>[0]
): Promise<SqlSessionStore> {
  await migrateSqliteSessions(database);
  return new SqlSessionStore(sqliteEngine(database), sqliteSessionProjects(database));
}
