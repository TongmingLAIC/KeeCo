CREATE TABLE monitor_run_timings (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  phase text NOT NULL,
  started_at timestamptz NOT NULL,
  elapsed_ms bigint NOT NULL,
  error_code text,
  strategy_version text
);
CREATE INDEX monitor_run_timings_lookup ON monitor_run_timings (run_id, started_at, id);
