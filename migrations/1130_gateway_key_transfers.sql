-- keeco-independent-migration
ALTER TABLE gateway_api_keys
  ADD COLUMN transfer_hash text,
  ADD COLUMN transfer_expires_at timestamptz;

CREATE UNIQUE INDEX gateway_api_keys_transfer_idx ON gateway_api_keys (transfer_hash)
  WHERE transfer_hash IS NOT NULL;
