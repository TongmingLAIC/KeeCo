-- Evidence item ids as rows. The array column stays for processes that still
-- write it; the triggers below keep both forms equal in either direction.
CREATE TABLE highlight_evidence_items (
  highlight_id text NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  PRIMARY KEY (highlight_id, item_id)
);
CREATE INDEX highlight_evidence_items_item ON highlight_evidence_items(item_id);

CREATE FUNCTION highlight_evidence_array_to_items() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  DELETE FROM highlight_evidence_items
    WHERE highlight_id = NEW.id AND item_id <> ALL (NEW.evidence_item_ids);
  INSERT INTO highlight_evidence_items(highlight_id, item_id)
    SELECT DISTINCT NEW.id, e.id FROM unnest(NEW.evidence_item_ids) AS e(id) WHERE e.id IS NOT NULL
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER highlights_evidence_array AFTER INSERT OR UPDATE OF evidence_item_ids ON highlights
  FOR EACH ROW EXECUTE FUNCTION highlight_evidence_array_to_items();

INSERT INTO highlight_evidence_items(highlight_id, item_id)
  SELECT DISTINCT h.id, e.id FROM highlights h, unnest(h.evidence_item_ids) AS e(id)
  WHERE e.id IS NOT NULL
  ON CONFLICT DO NOTHING;

CREATE FUNCTION highlight_evidence_items_to_array() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  target := CASE WHEN TG_OP = 'DELETE' THEN OLD.highlight_id ELSE NEW.highlight_id END;
  UPDATE highlights h SET evidence_item_ids = items.ids
    FROM (SELECT COALESCE(array_agg(i.item_id ORDER BY i.item_id), '{}') AS ids
          FROM highlight_evidence_items i WHERE i.highlight_id = target) items
    WHERE h.id = target AND h.evidence_item_ids IS DISTINCT FROM items.ids;
  RETURN NULL;
END $$;
CREATE TRIGGER highlight_evidence_items_array AFTER INSERT OR DELETE ON highlight_evidence_items
  FOR EACH ROW EXECUTE FUNCTION highlight_evidence_items_to_array();
