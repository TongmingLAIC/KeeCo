-- Outbound credential reads consult account links on every host. The Web host
-- records none, so its credentials read as unlinked, as they always have.
CREATE TABLE identity_account_connections (
  id text PRIMARY KEY,
  target_scope text NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('connecting','connected','revocation_pending','revoked'))
);
