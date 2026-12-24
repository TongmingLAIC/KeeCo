-- Cloud adapter of identity's finite peer grants. The instance is the node;
-- the existing account/device pairing remains the authorization subject.
CREATE TABLE identity_peer_grants (
  id TEXT PRIMARY KEY CHECK (keeco_is_uuid_v7(id)),
  pairing_id TEXT NOT NULL REFERENCES identity_pairing_invitations(id),
  resource_id TEXT NOT NULL REFERENCES identity_system_instances(id),
  account_id TEXT NOT NULL REFERENCES identity_accounts(id),
  device_id TEXT NOT NULL REFERENCES identity_login_devices(id),
  action TEXT NOT NULL CHECK (action='session.access'),
  scope_json JSONB NOT NULL,
  purpose TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revision INTEGER NOT NULL CHECK (revision>0),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX identity_peer_grants_account ON identity_peer_grants(account_id,device_id);
CREATE UNIQUE INDEX identity_peer_active_grant ON identity_peer_grants
  (pairing_id,resource_id,account_id,action,scope_json) WHERE revoked_at IS NULL;

ALTER TABLE session_drafts ADD COLUMN IF NOT EXISTS peer_binding JSONB;

-- Shared by original input admission and Run dispatch. No alternate input ledger.
CREATE FUNCTION keeco_peer_session_allowed(binding JSONB) RETURNS BOOLEAN
LANGUAGE SQL STABLE AS $$
 SELECT EXISTS (
   SELECT 1 FROM identity_peer_grants g
   JOIN identity_system_instances n ON n.id=g.resource_id AND n.slot='local'
   JOIN identity_accounts a ON a.id=g.account_id AND a.status='active' AND a.authentication_mode='account'
   JOIN identity_login_devices d ON d.id=g.device_id AND d.account_id=a.id AND d.blocked_at IS NULL
   JOIN identity_pairing_invitations p ON p.id=g.pairing_id AND p.account_id=a.id
     AND p.consumed_device_id=d.id AND p.revoked_at IS NULL AND p.purpose='device-connect'
   JOIN identity_device_credential_generations c ON c.device_id=d.id AND c.retired_at IS NULL
     AND c.issued_via='pairing:'||p.id
   WHERE g.id=binding->>'grantId' AND g.pairing_id=binding->>'pairingId'
     AND g.resource_id=binding->>'instanceId' AND g.account_id=binding->>'accountId'
     AND g.device_id=binding->>'deviceId' AND to_jsonb(g.revision)=binding->'revision'
     AND to_jsonb(c.generation)=binding->'credentialGeneration'
     AND g.action='session.access' AND g.revoked_at IS NULL
     AND g.expires_at>GREATEST(now(),COALESCE((SELECT floor FROM identity_trust_clock WHERE singleton=1),now()))
     AND (c.expires_at IS NULL OR c.expires_at>GREATEST(now(),COALESCE((SELECT floor FROM identity_trust_clock WHERE singleton=1),now())))
     AND g.scope_json->'session'->'sessionIds' ? (binding->>'sessionId')
     AND g.scope_json->'session'->'actions' ? 'input.submit'
 )
$$;

CREATE FUNCTION keeco_peer_session_admission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.authority_ceiling->'peerAccess' IS NOT NULL
   AND (NEW.authority_ceiling->'peerAccess'->>'sessionId' IS DISTINCT FROM NEW.session_id
     OR NOT keeco_peer_session_allowed(NEW.authority_ceiling->'peerAccess')) THEN
   RAISE EXCEPTION 'peer_session_authorization_revoked' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END
$$;
CREATE TRIGGER session_peer_input_admission BEFORE INSERT ON session_inputs
FOR EACH ROW EXECUTE FUNCTION keeco_peer_session_admission();
