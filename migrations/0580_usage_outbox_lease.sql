-- A claim's lease token fences settlement to the flusher that holds the entry.
ALTER TABLE usage_outbox ADD COLUMN lease_token text;
