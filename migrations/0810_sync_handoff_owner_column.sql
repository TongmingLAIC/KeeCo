-- The handoff owner column has one name on every host. A writer that supplies
-- only account_id still stores a complete row: the trigger fills the other.
ALTER TABLE sync_handoff_local_owners ADD COLUMN owner_id text;

CREATE FUNCTION sync_handoff_local_owners_fill_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.owner_id := COALESCE(NEW.owner_id, NEW.account_id);
    NEW.account_id := COALESCE(NEW.account_id, NEW.owner_id);
  ELSIF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    NEW.account_id := NEW.owner_id;
  ELSIF NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    NEW.owner_id := NEW.account_id;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER sync_handoff_local_owners_fill_owner
  BEFORE INSERT OR UPDATE ON sync_handoff_local_owners
  FOR EACH ROW EXECUTE FUNCTION sync_handoff_local_owners_fill_owner();

UPDATE sync_handoff_local_owners SET owner_id = account_id;

ALTER TABLE sync_handoff_local_owners ALTER COLUMN owner_id SET NOT NULL;
