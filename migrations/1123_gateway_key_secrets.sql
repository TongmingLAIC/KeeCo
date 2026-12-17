ALTER TABLE gateway_api_keys
  ADD COLUMN token_ciphertext text,
  ADD COLUMN owner_account_id text;
