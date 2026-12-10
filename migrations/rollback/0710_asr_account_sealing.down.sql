-- The earlier schema cannot hold a configuration sealed with its row identity.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM asr_settings WHERE sealed_config IS NOT NULL)
    OR EXISTS (SELECT 1 FROM asr_user_preferences WHERE sealed_config IS NOT NULL) THEN
    RAISE EXCEPTION 'asr configurations are sealed with their row identity; restore the backup taken before 0710 instead';
  END IF;
END $$;

DROP TRIGGER asr_user_preferences_earlier_write ON asr_user_preferences;
DROP FUNCTION asr_user_preferences_earlier_write();
DROP TRIGGER asr_settings_earlier_write ON asr_settings;
DROP FUNCTION asr_settings_earlier_write();
DROP INDEX asr_user_preferences_account;
ALTER TABLE asr_user_preferences
  DROP COLUMN account_id,
  DROP COLUMN sealed_config,
  DROP COLUMN config_format,
  DROP COLUMN sealed_aad,
  DROP COLUMN reseal_failed_at;
ALTER TABLE asr_settings
  DROP COLUMN sealed_config,
  DROP COLUMN config_format,
  DROP COLUMN reseal_failed_at;
