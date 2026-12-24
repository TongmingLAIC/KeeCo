ALTER TABLE office_word_collaboration_revisions RENAME TO office_collaboration_revisions;
ALTER TABLE office_collaboration_revisions ADD COLUMN replay_safe integer NOT NULL DEFAULT 0;
