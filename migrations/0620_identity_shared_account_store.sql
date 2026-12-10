-- One account store serves both hosts. Memberships carry the identifier and
-- creation time the local host keys them by; older writers leave both empty.
-- The local-owner tables it consults exist here as well and stay empty on a
-- host without a local owner.
ALTER TABLE identity_account_memberships
  ADD COLUMN IF NOT EXISTS id text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz;

CREATE TABLE IF NOT EXISTS host_owners (
  singleton integer PRIMARY KEY CHECK (singleton = 1),
  owner_id text NOT NULL UNIQUE,
  tenant_id text NOT NULL REFERENCES identity_tenants(id),
  owner_user_id text NOT NULL UNIQUE REFERENCES identity_users(id),
  device_id text NOT NULL UNIQUE,
  device_name text NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS host_owner_legacy_accounts (
  account_id text PRIMARY KEY REFERENCES identity_accounts(id),
  owner_id text NOT NULL REFERENCES host_owners(owner_id),
  migrated_at timestamptz NOT NULL
);
