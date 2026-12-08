-- Recovery filters on columns; the checks keep them in step with the facts.
ALTER TABLE mcp_installed_bindings
  ADD COLUMN state text,
  ADD COLUMN owner_lease_until text;

UPDATE mcp_installed_bindings
   SET state = facts->>'state', owner_lease_until = facts->>'ownerLeaseUntil';

ALTER TABLE mcp_installed_bindings
  ALTER COLUMN state SET NOT NULL,
  ADD CONSTRAINT mcp_installed_binding_state_columns CHECK (
    state = facts->>'state' AND owner_lease_until IS NOT DISTINCT FROM facts->>'ownerLeaseUntil'
  );

DROP INDEX IF EXISTS mcp_installed_bindings_suspended;
DROP INDEX IF EXISTS mcp_installed_bindings_recoverable;
CREATE INDEX mcp_installed_bindings_recoverable ON mcp_installed_bindings (state, owner_lease_until);
