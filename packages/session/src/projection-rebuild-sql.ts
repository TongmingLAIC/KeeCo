// Surviving rows keep their identities and timestamps when the rebuilt facts match.
export const reconcileItemConflict = `ON CONFLICT(session_id,id) DO UPDATE SET
  kind=excluded.kind,parent_item_id=excluded.parent_item_id,audience=excluded.audience,
  revision=excluded.revision,through_seq=excluded.through_seq,payload=excluded.payload,updated_at=excluded.updated_at
  WHERE (session_items.kind,session_items.parent_item_id,session_items.audience,session_items.revision,session_items.through_seq,session_items.payload)
    IS DISTINCT FROM (excluded.kind,excluded.parent_item_id,excluded.audience,excluded.revision,excluded.through_seq,excluded.payload)`;
