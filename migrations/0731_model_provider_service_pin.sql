-- The Model service registration a connection was saved against. The host pins existing rows
-- at startup to the registration that claims their address.
ALTER TABLE model_providers
  ADD COLUMN model_service_pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN model_service_id text,
  ADD COLUMN model_service_endpoint text,
  ADD COLUMN model_service_version text,
  ADD COLUMN model_service_digest text,
  ADD CONSTRAINT model_providers_model_service_pin CHECK (
    (model_service_id IS NULL AND model_service_endpoint IS NULL AND model_service_version IS NULL
      AND model_service_digest IS NULL)
    OR (model_service_pinned AND model_service_id IS NOT NULL
      AND model_service_endpoint IS NOT NULL AND model_service_version IS NOT NULL)
  );
