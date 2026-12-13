-- No code reads or writes approval_interaction_id; any value it holds stays in the backup table.
CREATE TABLE session_delivery_manifests_approval_interaction_id_backup AS
  SELECT id, approval_interaction_id FROM session_delivery_manifests
  WHERE approval_interaction_id IS NOT NULL;
ALTER TABLE session_delivery_manifests DROP COLUMN approval_interaction_id;

-- session_delivery_claims holds every executing target: 0650 copied them and its triggers kept both forms equal.
DROP TRIGGER session_delivery_claims_targets ON session_delivery_claims;
DROP FUNCTION session_delivery_claims_targets();
DROP TRIGGER session_delivery_manifests_relations ON session_delivery_manifests;

CREATE OR REPLACE FUNCTION session_delivery_manifests_relations() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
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

CREATE TRIGGER session_delivery_manifests_relations
  AFTER INSERT OR UPDATE OF receipts ON session_delivery_manifests
  FOR EACH ROW EXECUTE FUNCTION session_delivery_manifests_relations();

ALTER TABLE session_delivery_manifests DROP COLUMN executing_targets;
