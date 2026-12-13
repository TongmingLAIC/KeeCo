-- artifacts.updated_at orders the cloud sync stream, whose read bound comes
-- from the database clock. Every writer's stamp is therefore that clock's,
-- whatever instant the writer supplies.
CREATE FUNCTION artifacts_stamp_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER artifacts_stamp_updated_at
  BEFORE INSERT OR UPDATE ON artifacts
  FOR EACH ROW EXECUTE FUNCTION artifacts_stamp_updated_at();
