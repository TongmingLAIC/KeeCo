CREATE OR REPLACE FUNCTION highlight_enqueue_memory() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r memory_records%ROWTYPE; origin_session text;
BEGIN
 SELECT * INTO r FROM memory_records WHERE id=NEW.record_id;
 origin_session := NULLIF(current_setting('keeco.memory_source_session',true),'');
 INSERT INTO highlight_discovery_jobs(stream,source_id,event_key,session_id,payload)
 VALUES('memory',NEW.record_id,NEW.revision::text,origin_session,
   jsonb_build_object('revision',NEW.revision)) ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
DROP TRIGGER memory_command_version ON memory_commands;
DROP FUNCTION memory_command_version();
DROP TRIGGER memory_version_columns ON memory_versions;
DROP FUNCTION memory_version_columns();
ALTER TABLE memory_versions
  DROP COLUMN command_id,
  DROP COLUMN source_session_id,
  DROP COLUMN enabled,
  DROP COLUMN erased,
  DROP COLUMN updated_at;
