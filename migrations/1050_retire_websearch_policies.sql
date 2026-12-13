-- WebSearch uses the deployment's provider; tenant policies, their SIEM outbox and the management permission are removed.
DELETE FROM identity_permissions WHERE code = 'websearch.manage';
DROP TABLE websearch_siem_outbox;
DROP TABLE websearch_policies;
DELETE FROM websearch_providers WHERE kind = 'serpapi';
ALTER TABLE websearch_providers DROP CONSTRAINT websearch_providers_kind_check;
ALTER TABLE websearch_providers ADD CONSTRAINT websearch_providers_kind_check
  CHECK (kind IN ('duckduckgo', 'bing'));
