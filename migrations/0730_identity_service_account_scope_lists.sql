-- Service-account scope lists are JSON on every host. A writer that names only
-- the array columns, or only the JSON columns, still stores both: the trigger
-- keeps each pair equal until the array columns are dropped.
SET LOCAL statement_timeout = '5min';

ALTER TABLE identity_service_accounts
  ADD COLUMN allowed_endpoints jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN allowed_models jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN allowed_workspaces jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN allowed_ips jsonb NOT NULL DEFAULT '[]'::jsonb;

UPDATE identity_service_accounts SET
  allowed_endpoints = to_jsonb(endpoint_scope),
  allowed_models = to_jsonb(model_scope),
  allowed_workspaces = to_jsonb(workspace_scope),
  allowed_ips = to_jsonb(ip_allowlist);

CREATE FUNCTION identity_service_account_list(list jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(array_agg(value ORDER BY position), '{}')
  FROM jsonb_array_elements_text(list) WITH ORDINALITY AS item(value, position)
$$;

CREATE FUNCTION identity_service_accounts_scope_lists() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.allowed_endpoints <> '[]'::jsonb THEN
      NEW.endpoint_scope := identity_service_account_list(NEW.allowed_endpoints);
    ELSE
      NEW.allowed_endpoints := to_jsonb(NEW.endpoint_scope);
    END IF;
    IF NEW.allowed_models <> '[]'::jsonb THEN
      NEW.model_scope := identity_service_account_list(NEW.allowed_models);
    ELSE
      NEW.allowed_models := to_jsonb(NEW.model_scope);
    END IF;
    IF NEW.allowed_workspaces <> '[]'::jsonb THEN
      NEW.workspace_scope := identity_service_account_list(NEW.allowed_workspaces);
    ELSE
      NEW.allowed_workspaces := to_jsonb(NEW.workspace_scope);
    END IF;
    IF NEW.allowed_ips <> '[]'::jsonb THEN
      NEW.ip_allowlist := identity_service_account_list(NEW.allowed_ips);
    ELSE
      NEW.allowed_ips := to_jsonb(NEW.ip_allowlist);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.allowed_endpoints IS DISTINCT FROM OLD.allowed_endpoints THEN
    NEW.endpoint_scope := identity_service_account_list(NEW.allowed_endpoints);
  ELSIF NEW.endpoint_scope IS DISTINCT FROM OLD.endpoint_scope THEN
    NEW.allowed_endpoints := to_jsonb(NEW.endpoint_scope);
  END IF;
  IF NEW.allowed_models IS DISTINCT FROM OLD.allowed_models THEN
    NEW.model_scope := identity_service_account_list(NEW.allowed_models);
  ELSIF NEW.model_scope IS DISTINCT FROM OLD.model_scope THEN
    NEW.allowed_models := to_jsonb(NEW.model_scope);
  END IF;
  IF NEW.allowed_workspaces IS DISTINCT FROM OLD.allowed_workspaces THEN
    NEW.workspace_scope := identity_service_account_list(NEW.allowed_workspaces);
  ELSIF NEW.workspace_scope IS DISTINCT FROM OLD.workspace_scope THEN
    NEW.allowed_workspaces := to_jsonb(NEW.workspace_scope);
  END IF;
  IF NEW.allowed_ips IS DISTINCT FROM OLD.allowed_ips THEN
    NEW.ip_allowlist := identity_service_account_list(NEW.allowed_ips);
  ELSIF NEW.ip_allowlist IS DISTINCT FROM OLD.ip_allowlist THEN
    NEW.allowed_ips := to_jsonb(NEW.ip_allowlist);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER identity_service_accounts_scope_lists
  BEFORE INSERT OR UPDATE ON identity_service_accounts
  FOR EACH ROW EXECUTE FUNCTION identity_service_accounts_scope_lists();
