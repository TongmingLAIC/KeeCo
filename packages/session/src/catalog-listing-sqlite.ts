/** Discovery excludes original-app observations until KeeCo accepts an input. */
export const listedSessionSql = '(NOT s.external_history OR s.next_input_seq>1)';

export const ordinarySessionSql = `s.workspace_id=? AND s.lifecycle<>'tombstoned' AND ${listedSessionSql}
  AND NOT EXISTS (SELECT 1 FROM session_inputs i WHERE i.session_id=s.id
    AND i.tenant_id=s.tenant_id AND i.input_seq=1 AND i.debug_agent_id IS NOT NULL)`;

export const activeHumanMemberSql = `m.session_id=s.id AND m.tenant_id=s.tenant_id
  AND m.principal_type='human' AND m.status='active'`;
