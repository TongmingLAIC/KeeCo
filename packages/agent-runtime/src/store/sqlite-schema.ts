import type { SqliteStatement } from '@keeco/storage';

// T08: agent-runtime domain SQLite schema. Mirrors the PG ledger migrations
// (0002/0146/0147/0151-0155/0164/0200/0212/0246/0261) on one local owner file.
// The active-run index mirrors 0426_thermal_performance_indexes.sql.
// JSON values are stored as TEXT; timestamps as ISO-8601 UTC TEXT (lexicographic
// order == chronological order for identical format). The local owner only owns
// the default execution scope (NULL); `keeco_owns_execution(x)` equivalent is
// `x IS NULL`. Delegated scopes arrive with later edge-cloud batches.
//
// Column contract (static integration review 2026-10-17, vs PG migrations):
// - agent_call_correlations: 0146 + 0147 + native-input intent column — the
//   shape PgRunLedgerPort reads/writes (attempt_id NOT NULL, intent JSON).
// - agent_session_mappings: 0146 + 0147 with runtime_session_id as the renamed
//   dsh_session_id; the UNIQUE(runtime_session_id) is 0147's enforced
//   one-run-per-runtime-session rule, kept verbatim.
// - agent_run_inputs: 0147 + 0153 three-state form (no status column).
// - agent_run_tool_approvals: 0155 + 0261 policy columns — the exact shape
//   PgRunToolApprovalPort reads/writes (arguments_digest, runtime_session_id,
//   tool_name, arguments_json, writer_fence; timestamps ISO TEXT compare
//   lexicographically like the PG timestamptz order).
// - session_questions / session_delegations / session_delegation_resources:
//   NOT created by this domain. Sole DDL owner is the 'sessions' domain
//   (A03's SqliteSessionStore, migrate('sessions', v1+v2); interfaces.md §10
//   ruling 2026-10-17) — this schema must not CREATE same-named tables or
//   indexes. The agent-runtime domain declares the prerequisite instead:
//   sessions v1+v2 must migrate before any bridged execution path runs
//   (revalidate/recovery/admission read these tables; a missing table
//   surfaces as a SQL error and fails closed, never as a silent pass). A
//   missing column is a sessions v3 request through the mailbox, never an
//   ALTER from here. Timestamps in those tables follow A03's session-side
//   convention (INTEGER epoch-ms) because A03's SQL does arithmetic on them
//   (e.g. `answered_at + 300000 > ?`); booleans are INTEGER 0/1.

export const RUN_STORE_SCHEMA_VERSION = 1;

export const RUN_STORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  authority TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  idempotency_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  input TEXT NOT NULL,
  output TEXT,
  failure TEXT,
  budget TEXT NOT NULL,
  usage TEXT NOT NULL,
  lease_generation INTEGER NOT NULL,
  barrier TEXT NOT NULL,
  driver_state TEXT NOT NULL,
  driver_version INTEGER NOT NULL DEFAULT 0,
  binding TEXT,
  composition_publication_id TEXT,
  composition_generation INTEGER,
  composition_scope TEXT,
  execution_kind TEXT,
  execution_scope TEXT,
  approval_policy TEXT,
  session_id TEXT,
  parent_run_id TEXT,
  run_role TEXT,
  session_stop_epoch INTEGER,
  sealed_strategy TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_idempotency
  ON agent_runs (tenant_id, workspace_id, idempotency_key);
-- 0164's constructive one-non-terminal-root guarantee, predicate verbatim:
-- root AND continuation both hold the mainline slot (a continuation IS the
-- next root); children never do; NULL-role legacy rows stay outside. The
-- binding port's live_root_exists maps to a violation of THIS index, exactly
-- as PG's bindSessionRun maps its isUniqueViolation.
CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_one_live_root_per_session
  ON agent_runs (session_id)
  WHERE session_id IS NOT NULL AND run_role IN ('root', 'continuation')
    AND status IN ('pending', 'running', 'canceling');
CREATE INDEX IF NOT EXISTS agent_runs_session ON agent_runs (session_id);
CREATE INDEX IF NOT EXISTS agent_runs_status ON agent_runs (status);

CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL,
  checkpoint_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_tasks_run ON agent_tasks (run_id);

CREATE TABLE IF NOT EXISTS agent_calls (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT,
  input TEXT NOT NULL,
  idempotency_key TEXT,
  generation INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL,
  side_effect TEXT,
  deadline_at TEXT,
  result TEXT,
  error TEXT,
  approval TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_calls_run_idempotency
  ON agent_calls (run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_calls_run_status ON agent_calls (run_id, status);

CREATE TABLE IF NOT EXISTS agent_attempts (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  target_id TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  dispatched_at TEXT NOT NULL,
  settled_at TEXT,
  receipt TEXT
);
CREATE INDEX IF NOT EXISTS agent_attempts_run ON agent_attempts (run_id);
CREATE INDEX IF NOT EXISTS agent_attempts_call ON agent_attempts (call_id);
CREATE INDEX IF NOT EXISTS agent_attempts_recovery
  ON agent_attempts (status, lease_expires_at, dispatched_at);

CREATE TABLE IF NOT EXISTS agent_run_events (
  run_id TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (run_id, event_seq)
);

CREATE TABLE IF NOT EXISTS agent_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  call_id TEXT,
  generation INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  claimed INTEGER NOT NULL DEFAULT 0,
  claimed_by TEXT,
  claimed_at TEXT
);
CREATE INDEX IF NOT EXISTS agent_outbox_pending ON agent_outbox (claimed, id);

CREATE TABLE IF NOT EXISTS agent_checkpoints (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_checkpoints_run ON agent_checkpoints (run_id, created_at);

CREATE TABLE IF NOT EXISTS agent_call_correlations (
  run_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  runtime_call_id TEXT,
  provider_or_tool TEXT NOT NULL,
  kind TEXT NOT NULL,
  dispatch_state TEXT NOT NULL,
  writer_fence TEXT,
  intent TEXT,
  intent_recorded_at TEXT NOT NULL,
  receipt TEXT,
  receipt_recorded_at TEXT,
  PRIMARY KEY (run_id, call_id)
);
CREATE INDEX IF NOT EXISTS agent_call_correlations_state
  ON agent_call_correlations (run_id, dispatch_state);
CREATE INDEX IF NOT EXISTS agent_call_correlations_pending
  ON agent_call_correlations (run_id) WHERE receipt_recorded_at IS NULL;

CREATE TABLE IF NOT EXISTS agent_session_mappings (
  tenant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  parent_session_id TEXT,
  publication_id TEXT NOT NULL,
  generation_id TEXT NOT NULL,
  writer_fence TEXT NOT NULL,
  lease_expires_at TEXT,
  released_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, runtime_session_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_session_mappings_runtime
  ON agent_session_mappings (runtime_session_id);
CREATE INDEX IF NOT EXISTS agent_session_mappings_conversation
  ON agent_session_mappings (tenant_id, conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_run_inputs (
  run_id TEXT NOT NULL,
  input_id TEXT NOT NULL,
  input_seq INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  content TEXT NOT NULL,
  delivery_boundary TEXT,
  session_event_seq INTEGER,
  accepted_at TEXT,
  processed_at TEXT,
  processed_event_seq INTEGER,
  legacy_processed_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, input_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_run_inputs_seq
  ON agent_run_inputs (run_id, input_seq);
CREATE UNIQUE INDEX IF NOT EXISTS agent_run_inputs_session_event
  ON agent_run_inputs (run_id, session_event_seq)
  WHERE session_event_seq IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_run_tool_approvals (
  run_id TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  arguments_digest TEXT NOT NULL,
  arguments_json TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  writer_fence TEXT NOT NULL,
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  policy_revision INTEGER,
  policy_side_effect TEXT
    CHECK (policy_side_effect IN ('none', 'idempotent', 'external-unknown')),
  PRIMARY KEY (run_id, call_id)
);
CREATE INDEX IF NOT EXISTS agent_run_tool_approvals_pending
  ON agent_run_tool_approvals (run_id)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS agent_working_checkpoints (
  run_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  payload TEXT NOT NULL,
  digest TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_run_dispatch_fairness (
  actor TEXT PRIMARY KEY,
  served_at TEXT NOT NULL
);

-- EC-06a seam note: session_delegations carries execution_scope in the
-- sessions domain's v2 DDL (PG 0200 parity) — NULL means this node owns
-- execution; a remote-target delegation marks the target's scope and the
-- local pump skips it. This domain only READS those tables (see header).
`;

export function runStoreMigrateStatements(): SqliteStatement[] {
  return [{ sql: RUN_STORE_SCHEMA_SQL, script: true }];
}
