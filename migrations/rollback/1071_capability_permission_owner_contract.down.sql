ALTER TABLE capability_authorization_records ADD COLUMN account_id text;
UPDATE capability_authorization_records SET account_id = owner_id;
ALTER TABLE capability_authorization_records ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE capability_authorization_records
  ADD CONSTRAINT capability_authorization_records_account_id_fkey
  FOREIGN KEY (account_id) REFERENCES identity_accounts(id);
CREATE INDEX capability_authorization_records_owner
  ON capability_authorization_records(account_id,executor_key,created_at DESC);

ALTER TABLE account_capability_setting_events ADD COLUMN account_id text;
UPDATE account_capability_setting_events SET account_id = owner_id;
ALTER TABLE account_capability_setting_events ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE account_capability_setting_events
  ADD CONSTRAINT account_capability_setting_events_account_id_fkey
  FOREIGN KEY (account_id) REFERENCES identity_accounts(id) ON DELETE CASCADE;

ALTER TABLE account_capability_settings ADD COLUMN account_id text;
UPDATE account_capability_settings SET account_id = owner_id;
ALTER TABLE account_capability_settings ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE account_capability_settings
  ADD CONSTRAINT account_capability_settings_account_id_fkey
  FOREIGN KEY (account_id) REFERENCES identity_accounts(id);
ALTER TABLE account_capability_settings DROP CONSTRAINT account_capability_settings_owner_pkey;
ALTER TABLE account_capability_settings
  ADD CONSTRAINT account_capability_settings_account_pkey PRIMARY KEY (account_id, executor_key, capability);
CREATE INDEX account_capability_settings_owner
  ON account_capability_settings(owner_id,executor_key,capability);

ALTER TABLE capability_authorization_records DROP CONSTRAINT capability_authorization_records_owner_fkey;
ALTER TABLE account_capability_setting_events DROP CONSTRAINT account_capability_setting_events_owner_fkey;
ALTER TABLE account_capability_settings DROP CONSTRAINT account_capability_settings_owner_fkey;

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
