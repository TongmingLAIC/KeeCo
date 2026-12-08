-- Session memory is compared and set by column. A writer that still reads or
-- writes sessions.memory stays correct: triggers keep the two in step both
-- ways, and each stops at the other so neither fires its partner again.
CREATE TABLE session_memory (
  session_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  text text NOT NULL,
  revision integer NOT NULL,
  updated_at timestamptz,
  CONSTRAINT session_memory_session_fk FOREIGN KEY (session_id, tenant_id)
    REFERENCES sessions(id, tenant_id) ON DELETE CASCADE
);
CREATE TRIGGER reject_purged_tenant_write BEFORE INSERT OR UPDATE ON session_memory
  FOR EACH ROW EXECUTE FUNCTION reject_purged_tenant_write();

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

-- Backfilled before the reverse trigger exists, so it rewrites no session row.
INSERT INTO session_memory (session_id, tenant_id, text, revision, updated_at)
SELECT id, tenant_id, COALESCE(memory->>'text', ''), keeco_session_memory_revision(memory),
  keeco_session_memory_instant(memory->>'updatedAt')
FROM sessions
WHERE memory <> '{"text":"","revision":1}'::jsonb;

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
