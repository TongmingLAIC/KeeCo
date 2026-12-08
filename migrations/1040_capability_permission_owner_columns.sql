-- The capability permission owner column has one name on every host. A writer
-- that supplies only account_id still stores a complete row: the trigger fills the other.
ALTER TABLE account_capability_settings ADD COLUMN owner_id text;

CREATE FUNCTION account_capability_settings_fill_owner() RETURNS trigger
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

CREATE TRIGGER account_capability_settings_fill_owner
  BEFORE INSERT OR UPDATE ON account_capability_settings
  FOR EACH ROW EXECUTE FUNCTION account_capability_settings_fill_owner();

UPDATE account_capability_settings SET owner_id = account_id;

ALTER TABLE account_capability_settings ALTER COLUMN owner_id SET NOT NULL;

ALTER TABLE account_capability_setting_events ADD COLUMN owner_id text;

CREATE FUNCTION account_capability_setting_events_fill_owner() RETURNS trigger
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

CREATE TRIGGER account_capability_setting_events_fill_owner
  BEFORE INSERT OR UPDATE ON account_capability_setting_events
  FOR EACH ROW EXECUTE FUNCTION account_capability_setting_events_fill_owner();

UPDATE account_capability_setting_events SET owner_id = account_id;

ALTER TABLE account_capability_setting_events ALTER COLUMN owner_id SET NOT NULL;

ALTER TABLE capability_authorization_records ADD COLUMN owner_id text;

CREATE FUNCTION capability_authorization_records_fill_owner() RETURNS trigger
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

CREATE TRIGGER capability_authorization_records_fill_owner
  BEFORE INSERT OR UPDATE ON capability_authorization_records
  FOR EACH ROW EXECUTE FUNCTION capability_authorization_records_fill_owner();

UPDATE capability_authorization_records SET owner_id = account_id;

ALTER TABLE capability_authorization_records ALTER COLUMN owner_id SET NOT NULL;

CREATE INDEX account_capability_settings_owner
  ON account_capability_settings(owner_id,executor_key,capability);
CREATE INDEX capability_authorization_records_owner_id
  ON capability_authorization_records(owner_id,executor_key,created_at DESC);
