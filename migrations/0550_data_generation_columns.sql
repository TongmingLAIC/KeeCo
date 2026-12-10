-- The data repository filters on columns, and the owner column has one name
-- on every host. A writer that supplies only account_id and representation
-- still stores a complete row: the triggers fill the rest from what it wrote.
SET LOCAL statement_timeout = '5min';

ALTER TABLE data_generations
  ADD COLUMN owner_id text,
  ADD COLUMN source_resource text,
  ADD COLUMN name text,
  ADD COLUMN primary_source boolean;
ALTER TABLE data_heads ADD COLUMN owner_id text;
ALTER TABLE data_session_sources ADD COLUMN owner_id text;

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

-- The resource is the representation's own text, which is the resource key a
-- session binding stores.
CREATE FUNCTION data_generations_fill_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.source_resource := (NEW.representation #> '{source,resource}')::text;
  NEW.name := NEW.representation ->> 'name';
  NEW.primary_source := NEW.representation -> 'graphEvidence' IS NULL
    AND NEW.representation -> 'table' IS NULL;
  RETURN NEW;
END $$;

CREATE TRIGGER data_generations_fill_owner
  BEFORE INSERT OR UPDATE ON data_generations
  FOR EACH ROW EXECUTE FUNCTION data_owner_fill_columns();
CREATE TRIGGER data_generations_fill_columns
  BEFORE INSERT OR UPDATE ON data_generations
  FOR EACH ROW EXECUTE FUNCTION data_generations_fill_columns();
CREATE TRIGGER data_heads_fill_owner
  BEFORE INSERT OR UPDATE ON data_heads
  FOR EACH ROW EXECUTE FUNCTION data_owner_fill_columns();
CREATE TRIGGER data_session_sources_fill_owner
  BEFORE INSERT OR UPDATE ON data_session_sources
  FOR EACH ROW EXECUTE FUNCTION data_owner_fill_columns();

UPDATE data_generations SET owner_id = account_id;
UPDATE data_heads SET owner_id = account_id;
UPDATE data_session_sources SET owner_id = account_id;

ALTER TABLE data_generations
  ALTER COLUMN owner_id SET NOT NULL,
  ALTER COLUMN source_resource SET NOT NULL,
  ALTER COLUMN primary_source SET NOT NULL;
ALTER TABLE data_heads ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE data_session_sources ALTER COLUMN owner_id SET NOT NULL;

CREATE INDEX data_generations_owner_resource ON data_generations (owner_id, source_resource);
CREATE INDEX data_generations_owner_page ON data_generations (owner_id, id);
CREATE INDEX data_heads_owner ON data_heads (owner_id, source_key);
CREATE INDEX data_session_sources_owner ON data_session_sources (owner_id, session_id, source_key);

CREATE TABLE data_model_admissions (
  id text PRIMARY KEY,
  owner_id text NOT NULL,
  operation_id text NOT NULL,
  kind text NOT NULL
);
CREATE INDEX data_model_admissions_operation ON data_model_admissions (owner_id, operation_id, kind);
