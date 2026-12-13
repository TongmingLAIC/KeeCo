-- owner_id already holds each row's account_id: the dropped trigger kept them equal, and the check below proves it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM sync_handoff_local_owners WHERE account_id IS DISTINCT FROM owner_id) THEN
    RAISE EXCEPTION 'sync_handoff_local_owners account_id differs from owner_id';
  END IF;
END $$;

DROP TRIGGER sync_handoff_local_owners_fill_owner ON sync_handoff_local_owners;
DROP FUNCTION sync_handoff_local_owners_fill_owner();
ALTER TABLE sync_handoff_local_owners DROP COLUMN account_id;
