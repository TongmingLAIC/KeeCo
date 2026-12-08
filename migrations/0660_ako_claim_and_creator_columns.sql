-- A claim swap and a suite listing compare columns on every host. A writer
-- that supplies only the body still stores a complete row: the trigger fills
-- each column from the body it wrote.
SET LOCAL statement_timeout = '5min';

ALTER TABLE skill_upgrade_requests ADD COLUMN promotion_claim_id text;
ALTER TABLE ako_suites ADD COLUMN created_by text;

CREATE FUNCTION skill_upgrade_requests_fill_claim() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.promotion_claim_id := NEW.body->>'promotionClaimId';
  RETURN NEW;
END $$;

CREATE TRIGGER skill_upgrade_requests_fill_claim
  BEFORE INSERT OR UPDATE ON skill_upgrade_requests
  FOR EACH ROW EXECUTE FUNCTION skill_upgrade_requests_fill_claim();

CREATE FUNCTION ako_suites_fill_creator() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.created_by := NEW.body->>'createdBy';
  RETURN NEW;
END $$;

CREATE TRIGGER ako_suites_fill_creator
  BEFORE INSERT OR UPDATE ON ako_suites
  FOR EACH ROW EXECUTE FUNCTION ako_suites_fill_creator();

-- Rows of a deleted personal space refuse every write and are never read.
UPDATE skill_upgrade_requests r SET promotion_claim_id = r.body->>'promotionClaimId'
WHERE NOT EXISTS (SELECT 1 FROM personal_space_deletions d WHERE d.target_tenant_id = r.tenant_id);
UPDATE ako_suites s SET created_by = s.body->>'createdBy'
WHERE NOT EXISTS (SELECT 1 FROM personal_space_deletions d WHERE d.target_tenant_id = s.tenant_id);

CREATE INDEX ako_suites_creator ON ako_suites (tenant_id, created_by, created_at);
