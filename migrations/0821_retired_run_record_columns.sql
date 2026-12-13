-- Historical run lookups match the archived record by these columns.
ALTER TABLE retired_product_records
  ADD COLUMN record_id text GENERATED ALWAYS AS (record->>'id') STORED,
  ADD COLUMN collaboration_id text GENERATED ALWAYS AS (record->>'collaboration_id') STORED;
