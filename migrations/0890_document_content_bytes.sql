-- Stored byte length of document content, kept in step from content_ref or
-- inline bytes for writers that do not set it.
ALTER TABLE document_revisions ADD COLUMN content_bytes bigint;
ALTER TABLE document_proposals ADD COLUMN content_bytes bigint;

CREATE FUNCTION document_content_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.content_bytes := COALESCE((NEW.content_ref->>'bytes')::bigint, octet_length(NEW.content));
  RETURN NEW;
END $$;
CREATE TRIGGER document_revision_content_bytes BEFORE INSERT OR UPDATE OF content, content_ref, content_bytes
  ON document_revisions FOR EACH ROW EXECUTE FUNCTION document_content_bytes();
CREATE TRIGGER document_proposal_content_bytes BEFORE INSERT OR UPDATE OF content, content_ref, content_bytes
  ON document_proposals FOR EACH ROW EXECUTE FUNCTION document_content_bytes();

UPDATE document_revisions SET content_bytes = COALESCE((content_ref->>'bytes')::bigint, octet_length(content));
UPDATE document_proposals SET content_bytes = COALESCE((content_ref->>'bytes')::bigint, octet_length(content));

-- The latest revision of each document; a nameless revision is listed by its id.
CREATE VIEW document_sync_heads AS
  SELECT r.tenant_id, r.owner_user_id, r.document_id, r.version, r.content_digest, r.format,
    CASE WHEN r.source_name = '' THEN r.document_id ELSE r.source_name END AS source_name,
    r.created_at
  FROM document_revisions r
  WHERE r.version = (SELECT max(m.version) FROM document_revisions m
    WHERE m.tenant_id = r.tenant_id AND m.owner_user_id = r.owner_user_id AND m.document_id = r.document_id);
