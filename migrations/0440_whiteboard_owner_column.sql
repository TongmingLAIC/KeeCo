ALTER TABLE whiteboards RENAME COLUMN account_id TO owner_id;
ALTER INDEX whiteboards_account_updated RENAME TO whiteboards_owner_updated;
