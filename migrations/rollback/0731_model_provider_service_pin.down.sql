ALTER TABLE model_providers
  DROP CONSTRAINT model_providers_model_service_pin,
  DROP COLUMN model_service_digest,
  DROP COLUMN model_service_version,
  DROP COLUMN model_service_endpoint,
  DROP COLUMN model_service_id,
  DROP COLUMN model_service_pinned;
