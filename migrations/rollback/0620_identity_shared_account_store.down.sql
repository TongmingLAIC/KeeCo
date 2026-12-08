DROP TABLE IF EXISTS host_owner_legacy_accounts;
DROP TABLE IF EXISTS host_owners;
ALTER TABLE identity_account_memberships
  DROP COLUMN IF EXISTS created_at,
  DROP COLUMN IF EXISTS id;
