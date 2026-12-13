ALTER INDEX whiteboards_owner_updated RENAME TO whiteboards_account_updated;
ALTER TABLE whiteboards RENAME COLUMN owner_id TO account_id;
