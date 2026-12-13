DROP TRIGGER identity_service_accounts_scope_lists ON identity_service_accounts;
DROP FUNCTION identity_service_accounts_scope_lists();
DROP FUNCTION identity_service_account_list(jsonb);
ALTER TABLE identity_service_accounts
  DROP COLUMN allowed_endpoints,
  DROP COLUMN allowed_models,
  DROP COLUMN allowed_workspaces,
  DROP COLUMN allowed_ips;
