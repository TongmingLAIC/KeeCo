ALTER TABLE meeting_agenda_sources RENAME COLUMN account_id TO owner_id;
ALTER TABLE meeting_agenda_events RENAME COLUMN account_id TO owner_id;
ALTER TABLE meeting_agenda_projects RENAME COLUMN account_id TO owner_id;
