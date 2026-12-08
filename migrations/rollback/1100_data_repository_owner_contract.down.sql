DROP INDEX data_heads_generation;
DROP INDEX data_session_sources_resource;
ALTER TABLE data_heads
  DROP CONSTRAINT data_heads_owner_generation_fkey,
  DROP CONSTRAINT data_heads_pkey;
ALTER TABLE data_session_sources DROP CONSTRAINT data_session_sources_pkey;
ALTER TABLE data_generations DROP CONSTRAINT data_generations_owner_id_id_key;

ALTER TABLE data_generations ADD COLUMN account_id text;
ALTER TABLE data_heads ADD COLUMN account_id text;
ALTER TABLE data_session_sources ADD COLUMN account_id text;
UPDATE data_generations SET account_id = owner_id;
UPDATE data_heads SET account_id = owner_id;
UPDATE data_session_sources SET account_id = owner_id;

ALTER TABLE data_generations
  ALTER COLUMN account_id SET NOT NULL,
  ADD UNIQUE (account_id, id);
ALTER TABLE data_heads
  ALTER COLUMN account_id SET NOT NULL,
  ADD PRIMARY KEY (account_id, source_key),
  ADD FOREIGN KEY (account_id, generation_id) REFERENCES data_generations(account_id, id) ON DELETE RESTRICT;
ALTER TABLE data_session_sources
  ALTER COLUMN account_id SET NOT NULL,
  ADD PRIMARY KEY (account_id, session_id, source_key);

CREATE INDEX data_generations_account_page ON data_generations(account_id, id);
CREATE INDEX data_generations_resource ON data_generations(account_id, (representation::jsonb#>'{source,resource}'));
CREATE INDEX data_heads_generation ON data_heads(account_id, generation_id);
CREATE INDEX data_session_sources_resource ON data_session_sources(account_id, source_key, session_id);
CREATE INDEX data_heads_owner ON data_heads (owner_id, source_key);
CREATE INDEX data_session_sources_owner ON data_session_sources (owner_id, session_id, source_key);

CREATE FUNCTION data_owner_fill_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.owner_id := COALESCE(NEW.owner_id, NEW.account_id);
    NEW.account_id := COALESCE(NEW.account_id, NEW.owner_id);
  ELSIF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    NEW.account_id := NEW.owner_id;
  ELSIF NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    NEW.owner_id := NEW.account_id;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER data_generations_fill_owner
  BEFORE INSERT OR UPDATE ON data_generations
  FOR EACH ROW EXECUTE FUNCTION data_owner_fill_columns();
CREATE TRIGGER data_heads_fill_owner
  BEFORE INSERT OR UPDATE ON data_heads
  FOR EACH ROW EXECUTE FUNCTION data_owner_fill_columns();
CREATE TRIGGER data_session_sources_fill_owner
  BEFORE INSERT OR UPDATE ON data_session_sources
  FOR EACH ROW EXECUTE FUNCTION data_owner_fill_columns();
