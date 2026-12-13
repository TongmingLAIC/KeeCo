-- The endpoint-revocation sweep filters on the sealed attach endpoint as a
-- column. A writer that supplies only launch_spec still stores it: the trigger
-- derives the column from the spec on every insert and spec change.
SET LOCAL statement_timeout = '5min';

ALTER TABLE interaction_resources ADD COLUMN attach_endpoint_id text;

CREATE FUNCTION interaction_resources_attach_endpoint() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.attach_endpoint_id := NEW.launch_spec->>'attachEndpointId';
  RETURN NEW;
END $$;

CREATE TRIGGER interaction_resources_attach_endpoint
  BEFORE INSERT OR UPDATE OF launch_spec ON interaction_resources
  FOR EACH ROW EXECUTE FUNCTION interaction_resources_attach_endpoint();

UPDATE interaction_resources SET attach_endpoint_id = launch_spec->>'attachEndpointId'
 WHERE launch_spec ? 'attachEndpointId';

CREATE INDEX interaction_resources_attach_endpoint_idx
  ON interaction_resources (attach_endpoint_id);
