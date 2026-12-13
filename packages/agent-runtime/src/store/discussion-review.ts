import { discussionReviewQuery } from '@keeco/storage/session-discussion';
import type { RunSessionContext } from '../context.js';
import type { SubmitRunInput } from './port.js';

/** Reuse the exact source predicate at Run INSERT and before subsequent provider work. */
export function discussionReviewGuard(
  dialect: 'pg' | 'sqlite',
  tenantId: string,
  sessionId: string,
  principal: SubmitRunInput['principal'] | undefined,
  binding: Pick<NonNullable<SubmitRunInput['binding']>, 'agent'> | null | undefined,
  key: string,
  context: Omit<RunSessionContext, 'sections'> | undefined
) {
  const ref = context?.discussionReview;
  if (!ref) return;
  if (
    principal?.subject.kind !== 'user' ||
    !binding?.agent ||
    key !== 'session-input:' + ref.requestId ||
    context.executionOptions?.taskMode !== 'ask'
  )
    return { sql: 'SELECT 1 WHERE 1=0', params: [] };
  const q = discussionReviewQuery(
    dialect,
    tenantId,
    sessionId,
    principal.subject.id,
    ref.requestId,
    ref.inputId,
    binding.agent.agentId,
    binding.agent.revisionId
  );
  const p = (i: number) => (dialect === 'pg' ? '$' + (q.params.length + i) : '?');
  const params = [
    ...q.params,
    context.sourceInputSeq,
    context.answeringInputSeq ?? -1,
    context.policyRevision,
    ref.originalRequestId ?? ''
  ];
  let sql =
    'SELECT 1 FROM (' +
    q.sql +
    ') verified WHERE source_seq=' +
    p(1) +
    ' AND request_seq=' +
    p(2) +
    ' AND policy_revision=' +
    p(3) +
    " AND COALESCE(original_request_id,'')=" +
    p(4);
  if (ref.originalRequestId) {
    const original = discussionReviewQuery(
      dialect,
      tenantId,
      sessionId,
      principal.subject.id,
      ref.originalRequestId,
      ref.inputId,
      binding.agent.agentId,
      binding.agent.revisionId
    );
    const priorSql =
      dialect === 'pg'
        ? original.sql.replace(/\$(\d+)/g, (_, n: string) => '$' + (Number(n) + params.length))
        : original.sql;
    sql +=
      ' AND EXISTS (SELECT 1 FROM (' +
      priorSql +
      ') prior WHERE prior.request_seq<verified.request_seq)';
    params.push(...original.params);
  }
  return { sql, params };
}
