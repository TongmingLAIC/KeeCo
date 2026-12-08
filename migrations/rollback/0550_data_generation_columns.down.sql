DROP TABLE data_model_admissions;
DROP TRIGGER data_generations_fill_owner ON data_generations;
DROP TRIGGER data_generations_fill_columns ON data_generations;
DROP TRIGGER data_heads_fill_owner ON data_heads;
DROP TRIGGER data_session_sources_fill_owner ON data_session_sources;
DROP FUNCTION data_generations_fill_columns();
DROP FUNCTION data_owner_fill_columns();
DROP INDEX data_generations_owner_resource;
DROP INDEX data_generations_owner_page;
DROP INDEX data_heads_owner;
DROP INDEX data_session_sources_owner;
ALTER TABLE data_generations
  DROP COLUMN owner_id,
  DROP COLUMN source_resource,
  DROP COLUMN name,
  DROP COLUMN primary_source;
ALTER TABLE data_heads DROP COLUMN owner_id;
ALTER TABLE data_session_sources DROP COLUMN owner_id;
