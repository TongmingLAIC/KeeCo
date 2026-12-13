-- A personal speech preference belongs to the authoritative account, and a
-- configuration is sealed whole under the keyring with its row identity as
-- AAD. A writer that knows only the earlier columns still leaves a consistent
-- row: the triggers bind it to its account and retire a sealed configuration
-- it overwrote, which that writer neither reads nor replaces.
SET LOCAL statement_timeout = '5min';

ALTER TABLE asr_settings
  ADD COLUMN sealed_config text,
  ADD COLUMN config_format text,
  ADD COLUMN reseal_failed_at timestamptz;

ALTER TABLE asr_user_preferences
  ADD COLUMN account_id text,
  ADD COLUMN sealed_config text,
  ADD COLUMN config_format text,
  ADD COLUMN sealed_aad text,
  ADD COLUMN reseal_failed_at timestamptz;

-- Every current writer replaces sealed_config with a fresh ciphertext; only an
-- earlier writer changes updated_at and leaves it as it was.
CREATE FUNCTION asr_settings_earlier_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.sealed_config IS NOT NULL
    AND NEW.sealed_config IS NOT DISTINCT FROM OLD.sealed_config
    AND NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    NEW.sealed_config := NULL;
    NEW.config_format := NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER asr_settings_earlier_write
  BEFORE UPDATE ON asr_settings
  FOR EACH ROW EXECUTE FUNCTION asr_settings_earlier_write();

CREATE FUNCTION asr_user_preferences_earlier_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND OLD.sealed_config IS NOT NULL
    AND NEW.sealed_config IS NOT DISTINCT FROM OLD.sealed_config
    AND NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    NEW.sealed_config := NULL;
    NEW.config_format := NULL;
    NEW.sealed_aad := NULL;
  END IF;
  IF NEW.account_id IS NULL THEN
    NEW.account_id := (
      SELECT m.account_id FROM identity_account_memberships m
       WHERE m.user_id = NEW.user_id AND m.tenant_id = NEW.tenant_id AND m.status = 'linked'
         AND NOT EXISTS (
           SELECT 1 FROM asr_user_preferences p
            WHERE p.tenant_id = NEW.tenant_id AND p.account_id = m.account_id
              AND p.user_id <> NEW.user_id));
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER asr_user_preferences_earlier_write
  BEFORE INSERT OR UPDATE ON asr_user_preferences
  FOR EACH ROW EXECUTE FUNCTION asr_user_preferences_earlier_write();

-- A user's membership never moves to another account. Where one account wrote
-- through several memberships of a tenant, the linked one, else the latest,
-- is its preference; the others stay unbound and are kept.
UPDATE asr_user_preferences p SET account_id = c.account_id
  FROM (
    SELECT DISTINCT ON (q.tenant_id, m.account_id) q.tenant_id, q.user_id, m.account_id
      FROM asr_user_preferences q
      JOIN identity_account_memberships m ON m.user_id = q.user_id AND m.tenant_id = q.tenant_id
     ORDER BY q.tenant_id, m.account_id, m.status = 'linked' DESC, q.updated_at DESC
  ) c
 WHERE p.tenant_id = c.tenant_id AND p.user_id = c.user_id;

CREATE UNIQUE INDEX asr_user_preferences_account ON asr_user_preferences (tenant_id, account_id);
