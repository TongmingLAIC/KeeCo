DROP TRIGGER session_memory_to_sessions ON session_memory;
DROP TRIGGER session_memory_from_sessions ON sessions;
DROP FUNCTION session_memory_to_sessions();
DROP FUNCTION session_memory_from_sessions();
DROP TABLE session_memory;
DROP FUNCTION keeco_session_memory_revision(jsonb);
DROP FUNCTION keeco_session_memory_instant(text);
