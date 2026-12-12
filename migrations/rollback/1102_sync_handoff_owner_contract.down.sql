ALTER TABLE sync_handoff_local_owners ADD COLUMN account_id text;
UPDATE sync_handoff_local_owners SET account_id = owner_id;
ALTER TABLE sync_handoff_local_owners ALTER COLUMN account_id SET NOT NULL;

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
