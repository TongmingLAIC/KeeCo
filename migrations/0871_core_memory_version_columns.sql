-- Version facts that history reads and orders on, kept in step with writers
-- that write only the JSON snapshot and the command receipt.
ALTER TABLE memory_versions
  ADD COLUMN command_id text,
  ADD COLUMN source_session_id text,
  ADD COLUMN enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN erased boolean NOT NULL DEFAULT false,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

CREATE FUNCTION memory_version_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.enabled := COALESCE((NEW.data->>'enabled')::boolean, NEW.enabled);
  NEW.erased := COALESCE((NEW.data->>'erased')::boolean, (NEW.data->>'deleted')::boolean, false);
  NEW.updated_at := COALESCE((NEW.data->>'updatedAt')::timestamptz, NEW.updated_at);
  IF NEW.command_id IS NULL THEN
    SELECT c.command_id INTO NEW.command_id FROM memory_commands c
      WHERE c.record_id=NEW.record_id AND c.revision=NEW.revision;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER memory_version_columns BEFORE INSERT OR UPDATE OF data ON memory_versions
  FOR EACH ROW EXECUTE FUNCTION memory_version_columns();

-- Earlier writers insert the version before its command receipt.
CREATE FUNCTION memory_command_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE memory_versions SET command_id=NEW.command_id
    WHERE record_id=NEW.record_id AND revision=NEW.revision AND command_id IS NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER memory_command_version AFTER INSERT ON memory_commands
  FOR EACH ROW EXECUTE FUNCTION memory_command_version();

UPDATE memory_versions SET data=data;

-- The originating session travels on the version; earlier writers set the transaction setting.
CREATE OR REPLACE FUNCTION highlight_enqueue_memory() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE origin_session text;
BEGIN
 origin_session := COALESCE(NEW.source_session_id,
   NULLIF(current_setting('keeco.memory_source_session',true),''));
 INSERT INTO highlight_discovery_jobs(stream,source_id,event_key,session_id,payload)
 VALUES('memory',NEW.record_id,NEW.revision::text,origin_session,
   jsonb_build_object('revision',NEW.revision)) ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
