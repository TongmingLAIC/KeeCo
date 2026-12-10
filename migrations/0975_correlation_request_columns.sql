-- The run ledger filters model correlations on these columns instead of
-- fields inside the intent document. Generated in place: a backfill UPDATE
-- would fire the Session handoff fence on every correlation row.
ALTER TABLE agent_call_correlations
  ADD COLUMN request_purpose text GENERATED ALWAYS AS (intent #>> '{request,purpose}') STORED,
  ADD COLUMN boundary_version text GENERATED ALWAYS AS
    (intent #>> '{request,boundary,version}') STORED;
