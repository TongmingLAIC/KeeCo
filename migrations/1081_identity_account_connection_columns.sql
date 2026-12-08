-- Account links have one shape on every host. The Web host records none, so the
-- table is empty and its required columns need no default.
ALTER TABLE identity_account_connections
  ADD COLUMN owner_id text NOT NULL,
  ADD COLUMN remote_account_id text NOT NULL,
  ADD COLUMN device_id text,
  ADD COLUMN base_url text NOT NULL,
  -- Only the host-key sealed revocation proof, never plaintext.
  ADD COLUMN revocation_secret text,
  ADD COLUMN created_at timestamptz NOT NULL,
  ADD COLUMN updated_at timestamptz NOT NULL,
  ADD COLUMN instance_id text;
CREATE UNIQUE INDEX host_account_link_origin ON identity_account_connections(owner_id,base_url)
  WHERE state<>'revoked';
CREATE UNIQUE INDEX host_account_link_instance ON identity_account_connections(owner_id,instance_id)
  WHERE state<>'revoked' AND instance_id IS NOT NULL;
