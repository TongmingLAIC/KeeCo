-- Ordinary owner sessions opened explicitly to review an enterprise agent draft.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS authoring_agent_id text REFERENCES agents(id),
  ADD COLUMN IF NOT EXISTS authoring_draft_version bigint,
  ADD CONSTRAINT sessions_agent_draft_target_complete CHECK (
    (authoring_agent_id IS NULL AND authoring_draft_version IS NULL) OR
    (authoring_agent_id IS NOT NULL AND authoring_draft_version IS NOT NULL AND authoring_draft_version > 0)
  );
