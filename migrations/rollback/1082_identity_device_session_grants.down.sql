DROP TABLE identity_peer_grants;
ALTER TABLE identity_device_session_grants RENAME TO identity_peer_grants;
ALTER TABLE identity_peer_grants
  RENAME CONSTRAINT identity_device_session_grants_pkey TO identity_peer_grants_pkey;
ALTER INDEX identity_device_session_grants_account RENAME TO identity_peer_grants_account;
ALTER INDEX identity_device_session_active_grant RENAME TO identity_peer_active_grant;

CREATE OR REPLACE FUNCTION keeco_peer_session_allowed(binding JSONB) RETURNS BOOLEAN
LANGUAGE SQL STABLE AS $$
 SELECT EXISTS (
   SELECT 1 FROM identity_system_instances n
   JOIN identity_accounts a ON a.id=binding->>'accountId'
     AND a.status='active' AND a.authentication_mode='account'
   JOIN identity_login_devices d ON d.id=binding->>'deviceId'
     AND d.account_id=a.id AND d.blocked_at IS NULL
   JOIN identity_pairing_invitations p ON p.id=binding->>'pairingId' AND p.account_id=a.id
     AND p.consumed_device_id=d.id AND p.revoked_at IS NULL AND p.purpose='device-connect'
   JOIN identity_device_credential_generations c ON c.device_id=d.id AND c.retired_at IS NULL
     AND c.issued_via='pairing:'||p.id
   WHERE n.id=binding->>'instanceId' AND n.slot='local'
     AND to_jsonb(c.generation)=binding->'credentialGeneration'
     AND (c.expires_at IS NULL OR c.expires_at>GREATEST(now(),COALESCE((SELECT floor FROM identity_trust_clock WHERE singleton=1),now())))
     AND (
       (binding->>'authorization'='account-device'
         AND binding->>'grantId'=p.id AND binding->'revision'='1'::jsonb)
       OR (NOT (binding ? 'authorization') AND EXISTS (
         SELECT 1 FROM identity_peer_grants g
         WHERE g.id=binding->>'grantId' AND g.pairing_id=p.id
           AND g.resource_id=n.id AND g.account_id=a.id AND g.device_id=d.id
           AND to_jsonb(g.revision)=binding->'revision'
           AND g.action='session.access' AND g.revoked_at IS NULL
           AND g.expires_at>GREATEST(now(),COALESCE((SELECT floor FROM identity_trust_clock WHERE singleton=1),now()))
           AND g.scope_json->'session'->'sessionIds' ? (binding->>'sessionId')
           AND g.scope_json->'session'->'actions' ? 'input.submit'
       ))
     )
 )
$$;
