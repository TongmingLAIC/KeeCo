-- Optional display name for a particular provider connection. Existing rows use name.
ALTER TABLE model_providers ADD COLUMN alias TEXT;
