-- session_memory holds every session memory other than the initial one: 0812 copied them and its triggers kept both equal.
DROP TRIGGER session_memory_to_sessions ON session_memory;
DROP TRIGGER session_memory_from_sessions ON sessions;
DROP FUNCTION session_memory_to_sessions();
DROP FUNCTION session_memory_from_sessions();
DROP FUNCTION keeco_session_memory_revision(jsonb);
DROP FUNCTION keeco_session_memory_instant(text);
ALTER TABLE sessions DROP COLUMN memory;
