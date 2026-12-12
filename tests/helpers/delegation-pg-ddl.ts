/** The 'delegations' tables as their migrations create them, for schemas built by hand. */
export const DELEGATION_INBOX_PG_DDL = `
CREATE TABLE IF NOT EXISTS delegation_inbox_orders (
  tenant_id TEXT NOT NULL,
  order_key TEXT NOT NULL,
  initiator_scope TEXT NOT NULL,
  initiator_seq INTEGER NOT NULL,
  order_digest TEXT NOT NULL,
  task_prompt TEXT NOT NULL,
  result_schema TEXT NOT NULL,
  context TEXT NOT NULL,
  authority_ceiling TEXT NOT NULL DEFAULT 'null',
  hard_deadline BIGINT NOT NULL,
  budget_reference TEXT,
  materials_digest TEXT,
  materials TEXT,
  session_ref TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  state TEXT NOT NULL
    CHECK (state IN ('received', 'accepted', 'rejected', 'cancel_barred',
                     'canceling', 'completed', 'failed', 'result_expired')),
  reject_reason TEXT
    -- 十二轮 v1 修订（无已应用实例，与 SQLite 孪生同词表）：+budget_unprepared。
    -- 十三轮 v1 修订（同上）：+authority_transferred，R09 代次守卫的永久拒绝词。
    CHECK (reject_reason IS NULL OR reject_reason IN
           ('hard_deadline_passed', 'window_closed', 'order_conflict',
            'execution_unavailable', 'budget_unprepared', 'authority_transferred')),
  run_id TEXT,
  result_digest TEXT,
  result_retained_until BIGINT,
  received_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, order_key)
);
CREATE INDEX IF NOT EXISTS delegation_inbox_orders_recoverable
  ON delegation_inbox_orders (state, received_at)
  WHERE state IN ('received', 'completed');
-- 十六轮 v1 修订（与 SQLite 孪生同步）：R13 有界拒绝的容量探测索引——
-- partial index 只含未决行，探测最多扫 cap 行。
CREATE INDEX IF NOT EXISTS delegation_inbox_orders_live
  ON delegation_inbox_orders (tenant_id, state)
  WHERE state IN ('received', 'accepted', 'canceling');

CREATE TABLE IF NOT EXISTS delegation_inbox_watermarks (
  tenant_id TEXT NOT NULL,
  initiator_scope TEXT NOT NULL,
  closed_through INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, initiator_scope)
);

CREATE TABLE IF NOT EXISTS delegation_inbox_renewals (
  tenant_id TEXT NOT NULL,
  order_key TEXT NOT NULL,
  renewal_seq INTEGER NOT NULL,
  extended_deadline BIGINT NOT NULL,
  requested_at BIGINT NOT NULL,
  applied_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, order_key, renewal_seq)
);
`;

export const DELEGATION_PREPARATION_PG_DDL =
  "-- Admission dependency belongs to the original inbox; no new task lifecycle.\nALTER TABLE delegation_inbox_orders ADD COLUMN preparation_waiting TEXT\n  CHECK (preparation_waiting IS NULL OR preparation_waiting IN ('materials','tools'));\n";

export const DELEGATION_OUTBOX_PG_DDL = `
CREATE TABLE IF NOT EXISTS delegation_outbox_orders (
  tenant_id TEXT NOT NULL,
  order_key TEXT NOT NULL,
  initiator_scope TEXT NOT NULL,
  initiator_seq INTEGER NOT NULL,
  order_digest TEXT NOT NULL,
  payload TEXT NOT NULL,
  target_scope TEXT NOT NULL,
  session_id TEXT NOT NULL,
  delegation_id TEXT NOT NULL,
  cancel_requested_at BIGINT,
  renewal_seq INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, order_key)
);
CREATE INDEX IF NOT EXISTS delegation_outbox_orders_session
  ON delegation_outbox_orders (tenant_id, session_id);

CREATE TABLE IF NOT EXISTS delegation_initiator_seqs (
  tenant_id TEXT NOT NULL,
  initiator_scope TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, initiator_scope)
);
`;

export const DELEGATION_USAGE_PG_DDL = `
CREATE TABLE IF NOT EXISTS delegation_usage_records (
  tenant_id TEXT NOT NULL,
  usage_key TEXT NOT NULL,
  order_key TEXT,
  budget_reference TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('conservative', 'actual')),
  amount_cents BIGINT NOT NULL,
  basis TEXT,
  recorded_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, usage_key)
);
CREATE INDEX IF NOT EXISTS delegation_usage_records_reference
  ON delegation_usage_records (tenant_id, budget_reference);
`;

export const DELEGATION_UNPRICED_CALLS_PG_DDL = `
CREATE TABLE delegation_unpriced_calls (
  tenant_id text NOT NULL,
  usage_key text NOT NULL,
  budget_reference text NOT NULL,
  PRIMARY KEY (tenant_id, budget_reference, usage_key)
);
`;

export const DELEGATION_INBOX_CANCELLATIONS_PG_DDL = `
CREATE TABLE delegation_inbox_cancellations (
  tenant_id text NOT NULL,
  order_key text NOT NULL,
  requested_at bigint NOT NULL,
  PRIMARY KEY (tenant_id, order_key)
);
`;
