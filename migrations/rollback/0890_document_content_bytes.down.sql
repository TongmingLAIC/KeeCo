DROP VIEW document_sync_heads;
DROP TRIGGER document_proposal_content_bytes ON document_proposals;
DROP TRIGGER document_revision_content_bytes ON document_revisions;
DROP FUNCTION document_content_bytes();
ALTER TABLE document_proposals DROP COLUMN content_bytes;
ALTER TABLE document_revisions DROP COLUMN content_bytes;
