-- Every writer and reader of these tables uses owner_id, which 1040 backfilled and kept equal
-- to account_id. Refuse to contract if any row disagrees, so no value can be lost.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM account_capability_settings WHERE owner_id IS DISTINCT FROM account_id)
    OR EXISTS (SELECT 1 FROM account_capability_setting_events WHERE owner_id IS DISTINCT FROM account_id)
    OR EXISTS (SELECT 1 FROM capability_authorization_records WHERE owner_id IS DISTINCT FROM account_id)
  THEN
    RAISE EXCEPTION 'capability permission owner columns disagree with account_id';
  END IF;
END $$;

DROP TRIGGER account_capability_settings_fill_owner ON account_capability_settings;
DROP FUNCTION account_capability_settings_fill_owner();
DROP TRIGGER account_capability_setting_events_fill_owner ON account_capability_setting_events;
DROP FUNCTION account_capability_setting_events_fill_owner();
DROP TRIGGER capability_authorization_records_fill_owner ON capability_authorization_records;
DROP FUNCTION capability_authorization_records_fill_owner();

-- The owner stays a real account on the Web host.
ALTER TABLE account_capability_settings
  ADD CONSTRAINT account_capability_settings_owner_fkey
  FOREIGN KEY (owner_id) REFERENCES identity_accounts(id);
ALTER TABLE account_capability_setting_events
  ADD CONSTRAINT account_capability_setting_events_owner_fkey
  FOREIGN KEY (owner_id) REFERENCES identity_accounts(id) ON DELETE CASCADE;
ALTER TABLE capability_authorization_records
  ADD CONSTRAINT capability_authorization_records_owner_fkey
  FOREIGN KEY (owner_id) REFERENCES identity_accounts(id);

-- Dropping account_id also drops the primary key that contains it.
ALTER TABLE account_capability_settings DROP COLUMN account_id;
ALTER TABLE account_capability_settings
  ADD CONSTRAINT account_capability_settings_owner_pkey PRIMARY KEY (owner_id, executor_key, capability);
DROP INDEX account_capability_settings_owner;

ALTER TABLE account_capability_setting_events DROP COLUMN account_id;

DROP INDEX capability_authorization_records_owner;
ALTER TABLE capability_authorization_records DROP COLUMN account_id;
