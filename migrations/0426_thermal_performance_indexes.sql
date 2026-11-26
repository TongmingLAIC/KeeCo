-- Forward-only hot-path PostgreSQL indexes for unsettled budget reservations,
-- human decision expiry sweeps, external plugin uploads, and active agent runs.
-- Uses IF NOT EXISTS so repeated runs remain idempotent.
-- Migration index builds may exceed the default 5s pool statement_timeout on populated databases.

SET LOCAL statement_timeout = '5min';

CREATE INDEX IF NOT EXISTS resource_budget_reservations_unsettled_idx
  ON resource_budget_reservations (expires_at, id)
  WHERE NOT settled;

CREATE INDEX IF NOT EXISTS human_decision_status_expiry_idx
  ON human_decision_requests (status, expires_at);

CREATE INDEX IF NOT EXISTS plugin_resource_external_uploads_job_path_idx
  ON plugin_resource_external_uploads (job_id, path, id);

CREATE INDEX IF NOT EXISTS agent_runs_active_status_idx
  ON agent_runs (execution_scope, created_at, id)
  WHERE status IN ('pending', 'running', 'canceling');
