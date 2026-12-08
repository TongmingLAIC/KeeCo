-- owner_id already holds each row's account_id: the dropped trigger kept them equal, and the check below proves it.
SET LOCAL statement_timeout = '5min';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM data_generations WHERE account_id IS DISTINCT FROM owner_id)
    OR EXISTS (SELECT 1 FROM data_heads WHERE account_id IS DISTINCT FROM owner_id)
    OR EXISTS (SELECT 1 FROM data_session_sources WHERE account_id IS DISTINCT FROM owner_id) THEN
    RAISE EXCEPTION 'data repository account_id differs from owner_id';
  END IF;
END $$;

DROP TRIGGER data_generations_fill_owner ON data_generations;
DROP TRIGGER data_heads_fill_owner ON data_heads;
DROP TRIGGER data_session_sources_fill_owner ON data_session_sources;
DROP FUNCTION data_owner_fill_columns();

ALTER TABLE data_heads DROP COLUMN account_id;
ALTER TABLE data_session_sources DROP COLUMN account_id;
ALTER TABLE data_generations DROP COLUMN account_id;
DROP INDEX data_heads_owner;
DROP INDEX data_session_sources_owner;

-- A head may only point at a generation of the same owner.
ALTER TABLE data_generations
  ADD CONSTRAINT data_generations_owner_id_id_key UNIQUE (owner_id, id);
ALTER TABLE data_heads
  ADD CONSTRAINT data_heads_pkey PRIMARY KEY (owner_id, source_key),
  ADD CONSTRAINT data_heads_owner_generation_fkey FOREIGN KEY (owner_id, generation_id)
    REFERENCES data_generations(owner_id, id) ON DELETE RESTRICT;
ALTER TABLE data_session_sources
  ADD CONSTRAINT data_session_sources_pkey PRIMARY KEY (owner_id, session_id, source_key);

CREATE INDEX data_heads_generation ON data_heads(owner_id, generation_id);
CREATE INDEX data_session_sources_resource ON data_session_sources(owner_id, source_key, session_id);
