DROP INDEX mcp_installed_bindings_recoverable;
ALTER TABLE mcp_installed_bindings
  DROP CONSTRAINT mcp_installed_binding_state_columns,
  DROP COLUMN state,
  DROP COLUMN owner_lease_until;
CREATE INDEX mcp_installed_bindings_suspended ON mcp_installed_bindings (tenant_id, id)
  WHERE facts->>'state' = 'suspended';
CREATE INDEX mcp_installed_bindings_recoverable
  ON mcp_installed_bindings (tenant_id, (facts->>'ownerLeaseUntil'))
  WHERE facts->>'state' IN ('preparing','ready')
    AND jsonb_typeof(facts->'ownerLeaseUntil') = 'string';
