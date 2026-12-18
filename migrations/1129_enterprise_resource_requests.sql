-- keeco-independent-migration
CREATE TABLE enterprise_resource_requests (
  id text PRIMARY KEY CHECK (keeco_is_uuid_v7(id)),
  tenant_id text NOT NULL REFERENCES identity_tenants(id) ON DELETE CASCADE,
  subject_account_id text NOT NULL REFERENCES identity_accounts(id),
  subject_id text NOT NULL,
  subject_linked_at text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('Agent','Skill','Plugin','Mcp')),
  resource_id text NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 512),
  resource_binding text CHECK (length(resource_binding) BETWEEN 1 AND 512),
  resource_name text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  grant_id text REFERENCES enterprise_resource_grants(id) ON DELETE SET NULL,
  reviewed_by_account_id text REFERENCES identity_accounts(id),
  reviewed_at timestamptz,
  review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 500),
  CHECK (kind = 'Plugin' OR resource_binding IS NOT NULL),
  CHECK (status = 'approved' OR grant_id IS NULL),
  CHECK (status <> 'rejected' OR review_reason IS NOT NULL),
  CHECK ((status = 'pending') = (reviewed_by_account_id IS NULL)),
  CHECK ((status = 'pending') = (reviewed_at IS NULL))
);

CREATE UNIQUE INDEX enterprise_resource_requests_pending
  ON enterprise_resource_requests
    (tenant_id, subject_account_id, subject_id, subject_linked_at, kind, resource_id, COALESCE(resource_binding,''))
  WHERE status = 'pending';
CREATE INDEX enterprise_resource_requests_inbox
  ON enterprise_resource_requests (tenant_id, created_at, id) WHERE status = 'pending';
CREATE INDEX enterprise_resource_requests_history
  ON enterprise_resource_requests (tenant_id, subject_account_id, subject_id, subject_linked_at, created_at DESC);
