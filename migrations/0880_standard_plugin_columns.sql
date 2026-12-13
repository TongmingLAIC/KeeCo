-- Standard plugin state is filtered on real columns, and the serving projection
-- that admitted plugin uses commit against is kept as rows. Processes that
-- still write only the jsonb records stay in step through the triggers below.

ALTER TABLE plugin_standard_controls ADD COLUMN phase text;
UPDATE plugin_standard_controls SET phase = record->>'phase';
CREATE FUNCTION plugin_standard_control_phase() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.phase := NEW.record->>'phase';
  RETURN NEW;
END;
$$;
CREATE TRIGGER plugin_standard_control_phase
  BEFORE INSERT OR UPDATE ON plugin_standard_controls
  FOR EACH ROW EXECUTE FUNCTION plugin_standard_control_phase();
CREATE INDEX plugin_standard_controls_phase
  ON plugin_standard_controls (phase, tenant_id, id);

-- The partition's owner, set once; the revision advances with every change.
ALTER TABLE plugin_standard_tenants
  ADD COLUMN owner_key text,
  ADD COLUMN revision bigint NOT NULL DEFAULT 0;
UPDATE plugin_standard_tenants t SET owner_key = (
  SELECT (r.record->'owner'->>'kind') || ':' || (r.record->'owner'->>'id')
    FROM plugin_standard_revisions r WHERE r.tenant_id = t.tenant_id
   ORDER BY r.id LIMIT 1);
CREATE FUNCTION plugin_standard_tenant_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE plugin_standard_tenants
     SET owner_key = (NEW.record->'owner'->>'kind') || ':' || (NEW.record->'owner'->>'id')
   WHERE tenant_id = NEW.tenant_id AND owner_key IS NULL;
  RETURN NULL;
END;
$$;
CREATE TRIGGER plugin_standard_tenant_owner
  AFTER INSERT ON plugin_standard_revisions
  FOR EACH ROW EXECUTE FUNCTION plugin_standard_tenant_owner();

CREATE TABLE plugin_component_admissions (
  tenant_id text NOT NULL,
  installation_id text NOT NULL,
  component_id text NOT NULL,
  package_id text NOT NULL,
  package_key text NOT NULL,
  package_digest text NOT NULL,
  control_version bigint NOT NULL,
  resource_id text NOT NULL,
  requires_code_approval bigint NOT NULL,
  code_approved bigint NOT NULL,
  user_scope_id text,
  assets jsonb,
  PRIMARY KEY (tenant_id, installation_id, component_id)
);
CREATE INDEX plugin_component_admission_use
  ON plugin_component_admissions (tenant_id, package_key, component_id);

-- The same derivation the store writes: an enabled, active, idle installation's
-- live acquisitions, with the latest code approval of its exact revision.
CREATE FUNCTION plugin_refresh_component_admissions(target text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM plugin_component_admissions WHERE tenant_id = target;
  INSERT INTO plugin_component_admissions (tenant_id, installation_id, component_id, package_id,
    package_key, package_digest, control_version, resource_id, requires_code_approval,
    code_approved, user_scope_id, assets)
  SELECT i.tenant_id, i.id, acquisition->>'componentId', p.id, p.package_key,
         r.record->>'digest', i.control_version, acquisition->>'resourceId',
         CASE WHEN component->>'kind' IN ('bundle-host', 'client-module') THEN 1 ELSE 0 END,
         CASE WHEN (SELECT a.record->>'action' FROM plugin_standard_audits a
                     WHERE a.tenant_id = i.tenant_id
                       AND a.record->>'action' IN ('code_approved', 'code_revoked')
                       AND a.record->'detail'->>'packageId' = p.id
                       AND a.record->'detail'->>'digest' = r.record->>'digest'
                     ORDER BY a.id DESC LIMIT 1) = 'code_approved' THEN 1 ELSE 0 END,
         CASE WHEN i.scope_kind = 'user' THEN i.scope_id END,
         COALESCE((SELECT jsonb_agg(asset ORDER BY position)
                     FROM jsonb_array_elements(COALESCE(r.record->'assets', '[]'::jsonb))
                          WITH ORDINALITY AS assets(asset, position)
                    WHERE COALESCE(component->'assetPaths', '[]'::jsonb) ? (asset->>'path')),
                  '[]'::jsonb)
    FROM plugin_installations i
    JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id
    JOIN plugin_standard_controls c ON c.id = i.id AND c.tenant_id = i.tenant_id
    JOIN plugin_standard_revisions r ON r.id = p.id AND r.tenant_id = i.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(c.record->'acquisitions') = 'array'
           THEN c.record->'acquisitions' ELSE '[]'::jsonb END) AS acquisition
    CROSS JOIN LATERAL (
      SELECT value FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.record->'components') = 'array'
             THEN r.record->'components' ELSE '[]'::jsonb END) WITH ORDINALITY AS listed(value, position)
       WHERE value->>'id' = acquisition->>'componentId'
       ORDER BY position LIMIT 1) AS found(component)
   WHERE i.tenant_id = target
     AND i.desired_state = 'enabled' AND i.observed_state IN ('active', 'partially_active')
     AND c.record->>'phase' = 'idle' AND p.status = 'available'
     AND COALESCE(acquisition->>'released', 'false') <> 'true'
     AND COALESCE(acquisition->>'resourceId', '') <> ''
     AND COALESCE(acquisition->>'failure', '') = ''
     AND acquisition->>'controlVersion' = i.control_version::text
     AND acquisition->>'packageId' = p.id
  ON CONFLICT DO NOTHING;
END;
$$;

CREATE FUNCTION plugin_component_admissions_follow() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Installations and packages of other plugin platforms have no standard state.
  IF TG_TABLE_NAME = 'plugin_installations' AND NOT EXISTS (
       SELECT 1 FROM plugin_standard_controls WHERE id = NEW.id) THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'plugin_packages' AND NOT EXISTS (
       SELECT 1 FROM plugin_standard_revisions WHERE id = NEW.id) THEN
    RETURN NULL;
  END IF;
  PERFORM plugin_refresh_component_admissions(NEW.tenant_id);
  IF TG_OP = 'UPDATE' AND OLD.tenant_id IS DISTINCT FROM NEW.tenant_id THEN
    PERFORM plugin_refresh_component_admissions(OLD.tenant_id);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER plugin_component_admissions_installation
  AFTER INSERT OR UPDATE OF tenant_id, package_id, scope_kind, scope_id, desired_state,
    observed_state, control_version ON plugin_installations
  FOR EACH ROW EXECUTE FUNCTION plugin_component_admissions_follow();
CREATE TRIGGER plugin_component_admissions_package
  AFTER UPDATE OF tenant_id, package_key, status ON plugin_packages
  FOR EACH ROW EXECUTE FUNCTION plugin_component_admissions_follow();
CREATE TRIGGER plugin_component_admissions_revision
  AFTER INSERT OR UPDATE ON plugin_standard_revisions
  FOR EACH ROW EXECUTE FUNCTION plugin_component_admissions_follow();
CREATE TRIGGER plugin_component_admissions_control
  AFTER INSERT OR UPDATE ON plugin_standard_controls
  FOR EACH ROW EXECUTE FUNCTION plugin_component_admissions_follow();
CREATE TRIGGER plugin_component_admissions_audit
  AFTER INSERT OR UPDATE ON plugin_standard_audits
  FOR EACH ROW
  WHEN (NEW.record->>'action' IN ('code_approved', 'code_revoked'))
  EXECUTE FUNCTION plugin_component_admissions_follow();

SELECT plugin_refresh_component_admissions(tenant_id) FROM plugin_standard_tenants;
