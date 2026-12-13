SET LOCAL statement_timeout = '5min';

DROP TRIGGER session_delivery_manifests_relations ON session_delivery_manifests;

ALTER TABLE session_delivery_manifests ADD COLUMN executing_targets text[] NOT NULL DEFAULT '{}';
UPDATE session_delivery_manifests m SET executing_targets = c.targets
FROM (
  SELECT manifest_id, array_agg(target_id ORDER BY target_id) AS targets
  FROM session_delivery_claims GROUP BY manifest_id
) c
WHERE c.manifest_id = m.id;

ALTER TABLE session_delivery_manifests ADD COLUMN approval_interaction_id text;
UPDATE session_delivery_manifests m SET approval_interaction_id = b.approval_interaction_id
FROM session_delivery_manifests_approval_interaction_id_backup b
WHERE b.id = m.id;
DROP TABLE session_delivery_manifests_approval_interaction_id_backup;

CREATE OR REPLACE FUNCTION session_delivery_manifests_relations() RETURNS trigger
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

CREATE FUNCTION session_delivery_claims_targets() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE session_delivery_manifests
    SET executing_targets = array_append(executing_targets, NEW.target_id)
    WHERE id = NEW.manifest_id AND NOT (NEW.target_id = ANY (executing_targets));
  RETURN NULL;
END $$;

CREATE TRIGGER session_delivery_manifests_relations
  AFTER INSERT OR UPDATE OF executing_targets, receipts ON session_delivery_manifests
  FOR EACH ROW EXECUTE FUNCTION session_delivery_manifests_relations();

CREATE TRIGGER session_delivery_claims_targets
  AFTER INSERT ON session_delivery_claims
  FOR EACH ROW EXECUTE FUNCTION session_delivery_claims_targets();
