/**
 * SQL boolean: the Session whose id and tenant are the bound values `session`
 * and `tenant` waits on a question. The question blocks while the mainline Run
 * that asked it is live or finished in the current stop epoch and its
 * principal is still an active owner or editor who may see the question's
 * source input. Input admission, queue claiming and Run insertion read the
 * same predicate, on PostgreSQL and SQLite alike.
 */
export function blockingQuestionSql(session: string, tenant: string): string {
  return `EXISTS (SELECT 1 FROM session_questions q
    JOIN sessions s ON s.id = q.session_id AND s.tenant_id = q.tenant_id
    JOIN agent_runs r ON r.id = q.asked_by_run AND r.session_id = s.id AND r.tenant_id = s.tenant_id
    JOIN session_memberships m ON m.session_id = s.id AND m.tenant_id = s.tenant_id
      AND m.principal_id = r.principal_subject_id
      AND m.principal_type = CASE WHEN r.principal_subject_kind = 'user' THEN 'human' ELSE 'service' END
    WHERE s.id = ${session} AND s.tenant_id = ${tenant}
      AND q.status = 'asked' AND q.blocking = 'run'
      AND r.run_role IN ('root', 'continuation') AND r.parent_run_id IS NULL
      AND r.status IN ('pending', 'running', 'succeeded')
      AND r.session_stop_epoch = s.stop_epoch
      AND m.status = 'active' AND m.role IN ('owner', 'editor')
      AND (m.history_grant OR COALESCE(m.history_from_input_seq, s.next_input_seq) <= q.source_input_seq))`;
}
