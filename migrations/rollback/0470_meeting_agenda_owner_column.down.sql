ALTER TABLE meeting_agenda_projects RENAME COLUMN owner_id TO account_id;
ALTER TABLE meeting_agenda_events RENAME COLUMN owner_id TO account_id;
ALTER TABLE meeting_agenda_sources RENAME COLUMN owner_id TO account_id;
