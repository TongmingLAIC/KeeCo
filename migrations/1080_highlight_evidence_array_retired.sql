-- highlight_evidence_items holds every evidence id the array held: 0872 copied
-- them and its triggers kept both forms equal until now.
DROP TRIGGER highlight_evidence_items_array ON highlight_evidence_items;
DROP FUNCTION highlight_evidence_items_to_array();
DROP TRIGGER highlights_evidence_array ON highlights;
DROP FUNCTION highlight_evidence_array_to_items();

CREATE OR REPLACE FUNCTION highlight_redact_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE highlights SET title='来源已删除',note=NULL,reason=NULL,excerpt=NULL,
   source_locator=NULL,occurrence='{}',redacted=true,revision=revision+1
 WHERE source_id=OLD.id OR EXISTS (SELECT 1 FROM highlight_evidence_items e
   WHERE e.highlight_id=highlights.id AND e.item_id=OLD.id);
 UPDATE highlight_ops SET detail='{}' WHERE highlight_id IN
   (SELECT id FROM highlights h WHERE h.source_id=OLD.id OR EXISTS (SELECT 1 FROM highlight_evidence_items e
     WHERE e.highlight_id=h.id AND e.item_id=OLD.id));
 RETURN OLD;
END $$;

ALTER TABLE highlights DROP COLUMN evidence_item_ids;
