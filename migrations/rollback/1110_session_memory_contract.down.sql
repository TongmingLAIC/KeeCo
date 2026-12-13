SET LOCAL statement_timeout = '5min';

CREATE FUNCTION pg_temp.keeco_session_memory_of(text, text) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((
    SELECT jsonb_build_object('text', m.text, 'revision', m.revision)
      || CASE WHEN m.updated_at IS NULL THEN '{}'::jsonb
         ELSE jsonb_build_object('updatedAt', m.updated_at) END
    FROM session_memory m WHERE m.session_id = $1 AND m.tenant_id = $2
  ), '{"text":"","revision":1}'::jsonb)
$$;

-- Rewriting the column fires no row trigger, so a session a handoff froze is restored too.
ALTER TABLE sessions ADD COLUMN memory jsonb;
ALTER TABLE sessions
  ALTER COLUMN memory TYPE jsonb USING pg_temp.keeco_session_memory_of(id, tenant_id),
  ALTER COLUMN memory SET DEFAULT '{"text":"","revision":1}'::jsonb,
  ALTER COLUMN memory SET NOT NULL;

CREATE FUNCTION keeco_session_memory_instant(value text) RETURNS timestamptz
LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN value::timestamptz;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

CREATE FUNCTION keeco_session_memory_revision(memory jsonb) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(memory->'revision') = 'number'
    AND memory->>'revision' ~ '^[1-9][0-9]{0,8}$' THEN (memory->>'revision')::integer ELSE 1 END
$$;

CREATE FUNCTION session_memory_from_sessions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  INSERT INTO session_memory (session_id, tenant_id, text, revision, updated_at)
  VALUES (NEW.id, NEW.tenant_id, COALESCE(NEW.memory->>'text', ''),
    keeco_session_memory_revision(NEW.memory), keeco_session_memory_instant(NEW.memory->>'updatedAt'))
  ON CONFLICT (session_id) DO UPDATE SET text = excluded.text, revision = excluded.revision,
    updated_at = excluded.updated_at;
  RETURN NULL;
END $$;

CREATE TRIGGER session_memory_from_sessions AFTER UPDATE OF memory ON sessions
  FOR EACH ROW WHEN (OLD.memory IS DISTINCT FROM NEW.memory)
  EXECUTE FUNCTION session_memory_from_sessions();

CREATE FUNCTION session_memory_to_sessions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  UPDATE sessions SET memory = jsonb_build_object('text', NEW.text, 'revision', NEW.revision)
    || CASE WHEN NEW.updated_at IS NULL THEN '{}'::jsonb
       ELSE jsonb_build_object('updatedAt', NEW.updated_at) END
  WHERE id = NEW.session_id AND tenant_id = NEW.tenant_id;
  RETURN NULL;
END $$;

CREATE TRIGGER session_memory_to_sessions AFTER INSERT OR UPDATE ON session_memory
  FOR EACH ROW EXECUTE FUNCTION session_memory_to_sessions();
