-- Run ownership and Session membership checks match the submitting principal
-- on these columns instead of on fields inside agent_runs.input.
ALTER TABLE agent_runs
  ADD COLUMN principal_subject_id text GENERATED ALWAYS AS
    (input #>> '{principal,subject,id}') STORED,
  ADD COLUMN principal_subject_kind text GENERATED ALWAYS AS
    (input #>> '{principal,subject,kind}') STORED;
