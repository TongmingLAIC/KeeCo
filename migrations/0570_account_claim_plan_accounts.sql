-- Claim lookups compare the plan's accounts as columns. The trigger derives
-- them from the record, so a writer that stores only the record keeps them.
SET LOCAL statement_timeout = '5min';

ALTER TABLE account_claim_plans
  ADD COLUMN from_account_id text,
  ADD COLUMN to_account_id text;

CREATE FUNCTION account_claim_plans_fill_accounts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.from_account_id := NEW.record->'from'->>'accountId';
  NEW.to_account_id := NEW.record->'to'->>'accountId';
  RETURN NEW;
END $$;

CREATE TRIGGER account_claim_plans_fill_accounts
  BEFORE INSERT OR UPDATE ON account_claim_plans
  FOR EACH ROW EXECUTE FUNCTION account_claim_plans_fill_accounts();

UPDATE account_claim_plans SET
  from_account_id = record->'from'->>'accountId',
  to_account_id = record->'to'->>'accountId';
