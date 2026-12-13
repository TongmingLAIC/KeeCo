DROP TRIGGER session_meetings_fill_columns ON session_meetings;
DROP FUNCTION session_meetings_fill_columns();
DROP INDEX session_meetings_research_due;
DROP INDEX session_meetings_owner;
ALTER TABLE session_meetings
  DROP COLUMN owner_id,
  DROP COLUMN research_enabled,
  DROP COLUMN created_at,
  DROP COLUMN research_due_at;
