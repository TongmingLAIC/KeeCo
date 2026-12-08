ALTER TABLE highlights ADD COLUMN evidence_item_ids text[] NOT NULL DEFAULT '{}';
UPDATE highlights h SET evidence_item_ids = items.ids
  FROM (SELECT highlight_id, array_agg(item_id ORDER BY item_id) AS ids
        FROM highlight_evidence_items GROUP BY highlight_id) items
  WHERE h.id = items.highlight_id;

CREATE OR REPLACE FUNCTION highlight_redact_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE highlights SET title='来源已删除',note=NULL,reason=NULL,excerpt=NULL,
   source_locator=NULL,occurrence='{}',redacted=true,revision=revision+1
 WHERE source_id=OLD.id OR OLD.id=ANY(evidence_item_ids);
 UPDATE highlight_ops SET detail='{}' WHERE highlight_id IN
   (SELECT id FROM highlights WHERE source_id=OLD.id OR OLD.id=ANY(evidence_item_ids));
 RETURN OLD;
END $$;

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
