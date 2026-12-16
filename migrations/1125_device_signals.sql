CREATE TABLE device_signals (
  owner_id TEXT NOT NULL,
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_ref TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  record JSONB NOT NULL,
  UNIQUE (owner_id, source, external_ref)
);
CREATE INDEX device_signals_owner_at ON device_signals (owner_id, at);

CREATE TABLE device_signal_cursors (
  owner_id TEXT NOT NULL,
  source TEXT NOT NULL,
  seen_at TIMESTAMPTZ NOT NULL,
  UNIQUE (owner_id, source)
);

CREATE TABLE device_access_log (
  owner_id TEXT NOT NULL,
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  scope JSONB NOT NULL,
  count INTEGER NOT NULL,
  truncated BOOLEAN NOT NULL,
  at TIMESTAMPTZ NOT NULL
);
CREATE INDEX device_access_log_owner_at ON device_access_log (owner_id, at);
