ALTER TABLE projects ADD COLUMN auxiliary_folders jsonb
  CHECK (auxiliary_folders IS NULL OR (local_path IS NOT NULL AND jsonb_typeof(auxiliary_folders) = 'array'));
