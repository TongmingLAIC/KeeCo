-- Delivery claims, receipt outcomes and validation dependencies are rows that
-- every host selects by column. The array and JSON columns stay authoritative
-- for writers that predate the rows: triggers keep both forms in step, in
-- either direction for claims, which both forms decide.
SET LOCAL statement_timeout = '5min';

CREATE TABLE session_delivery_claims (
  manifest_id text NOT NULL REFERENCES session_delivery_manifests (id),
  target_id text NOT NULL,
  PRIMARY KEY (manifest_id, target_id)
);

CREATE TABLE session_delivery_receipts (
  manifest_id text NOT NULL REFERENCES session_delivery_manifests (id),
  target_id text NOT NULL,
  outcome text NOT NULL,
  PRIMARY KEY (manifest_id, target_id)
);

CREATE TABLE artifact_validation_dependencies (
  session_id text NOT NULL,
  resource_id text NOT NULL,
  version_ref text NOT NULL,
  to_content_ref text NOT NULL,
  PRIMARY KEY (session_id, resource_id, version_ref, to_content_ref),
  FOREIGN KEY (session_id, resource_id, version_ref)
    REFERENCES artifact_validations (session_id, resource_id, version_ref) ON DELETE CASCADE
);
CREATE INDEX artifact_validation_dependencies_ref_idx
  ON artifact_validation_dependencies (session_id, to_content_ref);

CREATE FUNCTION session_delivery_manifests_relations() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO session_delivery_claims (manifest_id, target_id)
    SELECT DISTINCT NEW.id, t.target_id FROM unnest(NEW.executing_targets) AS t(target_id)
    WHERE t.target_id IS NOT NULL
    ON CONFLICT (manifest_id, target_id) DO NOTHING;
  IF TG_OP = 'INSERT' OR NEW.receipts IS DISTINCT FROM OLD.receipts THEN
    DELETE FROM session_delivery_receipts WHERE manifest_id = NEW.id;
    INSERT INTO session_delivery_receipts (manifest_id, target_id, outcome)
      SELECT DISTINCT ON (r.value->>'targetId') NEW.id, r.value->>'targetId', r.value->>'outcome'
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.receipts) = 'array'
        THEN NEW.receipts ELSE '[]'::jsonb END) WITH ORDINALITY AS r(value, position)
      WHERE jsonb_typeof(r.value->'targetId') = 'string'
        AND jsonb_typeof(r.value->'outcome') = 'string'
      ORDER BY r.value->>'targetId', r.position DESC;
  END IF;
  RETURN NULL;
END $$;

-- A claim of the new form appears in the array, so a writer that still
-- decides by the array sees it.
CREATE FUNCTION session_delivery_claims_targets() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE session_delivery_manifests
    SET executing_targets = array_append(executing_targets, NEW.target_id)
    WHERE id = NEW.manifest_id AND NOT (NEW.target_id = ANY (executing_targets));
  RETURN NULL;
END $$;

CREATE FUNCTION artifact_validations_dependencies() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM artifact_validation_dependencies
    WHERE session_id = NEW.session_id AND resource_id = NEW.resource_id
      AND version_ref = NEW.version_ref;
  INSERT INTO artifact_validation_dependencies
      (session_id, resource_id, version_ref, to_content_ref)
    SELECT DISTINCT NEW.session_id, NEW.resource_id, NEW.version_ref, d.value->>'toContentRef'
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.validated_against) = 'array'
      THEN NEW.validated_against ELSE '[]'::jsonb END) AS d(value)
    WHERE jsonb_typeof(d.value->'toContentRef') = 'string';
  RETURN NULL;
END $$;

-- Creating the triggers waits for the writers in flight and holds back the
-- rest until this commits, so the backfill below misses no row.
CREATE TRIGGER session_delivery_manifests_relations
  AFTER INSERT OR UPDATE OF executing_targets, receipts ON session_delivery_manifests
  FOR EACH ROW EXECUTE FUNCTION session_delivery_manifests_relations();

CREATE TRIGGER session_delivery_claims_targets
  AFTER INSERT ON session_delivery_claims
  FOR EACH ROW EXECUTE FUNCTION session_delivery_claims_targets();

CREATE TRIGGER artifact_validations_dependencies
  AFTER INSERT OR UPDATE OF validated_against ON artifact_validations
  FOR EACH ROW EXECUTE FUNCTION artifact_validations_dependencies();

INSERT INTO session_delivery_claims (manifest_id, target_id)
  SELECT DISTINCT m.id, t.target_id
  FROM session_delivery_manifests m CROSS JOIN LATERAL unnest(m.executing_targets) AS t(target_id)
  WHERE t.target_id IS NOT NULL
  ON CONFLICT (manifest_id, target_id) DO NOTHING;

INSERT INTO session_delivery_receipts (manifest_id, target_id, outcome)
  SELECT DISTINCT ON (m.id, r.value->>'targetId') m.id, r.value->>'targetId', r.value->>'outcome'
  FROM session_delivery_manifests m
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.receipts) = 'array'
    THEN m.receipts ELSE '[]'::jsonb END) WITH ORDINALITY AS r(value, position)
  WHERE jsonb_typeof(r.value->'targetId') = 'string'
    AND jsonb_typeof(r.value->'outcome') = 'string'
  ORDER BY m.id, r.value->>'targetId', r.position DESC
  ON CONFLICT (manifest_id, target_id) DO NOTHING;

INSERT INTO artifact_validation_dependencies (session_id, resource_id, version_ref, to_content_ref)
  SELECT DISTINCT v.session_id, v.resource_id, v.version_ref, d.value->>'toContentRef'
  FROM artifact_validations v
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(v.validated_against) = 'array'
    THEN v.validated_against ELSE '[]'::jsonb END) AS d(value)
  WHERE jsonb_typeof(d.value->'toContentRef') = 'string'
  ON CONFLICT DO NOTHING;
