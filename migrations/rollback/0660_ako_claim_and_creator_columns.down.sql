DROP INDEX ako_suites_creator;
DROP TRIGGER ako_suites_fill_creator ON ako_suites;
DROP FUNCTION ako_suites_fill_creator();
DROP TRIGGER skill_upgrade_requests_fill_claim ON skill_upgrade_requests;
DROP FUNCTION skill_upgrade_requests_fill_claim();
ALTER TABLE ako_suites DROP COLUMN created_by;
ALTER TABLE skill_upgrade_requests DROP COLUMN promotion_claim_id;
