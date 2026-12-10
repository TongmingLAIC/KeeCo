-- Run admission seals this text and later compares it exactly, so every
-- writer, including one that predates the column, stores it at the full
-- precision of linked_at.
SET LOCAL statement_timeout = '5min';

ALTER TABLE identity_account_memberships ADD COLUMN linked_at_epoch text;

CREATE FUNCTION identity_account_memberships_linked_epoch() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.linked_at_epoch := EXTRACT(EPOCH FROM NEW.linked_at)::text;
  RETURN NEW;
END $$;

CREATE TRIGGER identity_account_memberships_linked_epoch
  BEFORE INSERT OR UPDATE ON identity_account_memberships
  FOR EACH ROW EXECUTE FUNCTION identity_account_memberships_linked_epoch();

-- A deleted personal space refuses every write to its rows; they keep no fence.
UPDATE identity_account_memberships m
   SET linked_at_epoch = EXTRACT(EPOCH FROM m.linked_at)::text
 WHERE NOT EXISTS (
   SELECT 1 FROM personal_space_deletions d WHERE d.target_tenant_id = m.tenant_id);
