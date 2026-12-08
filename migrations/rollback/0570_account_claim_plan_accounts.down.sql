DROP TRIGGER account_claim_plans_fill_accounts ON account_claim_plans;
DROP FUNCTION account_claim_plans_fill_accounts();
ALTER TABLE account_claim_plans
  DROP COLUMN from_account_id,
  DROP COLUMN to_account_id;
