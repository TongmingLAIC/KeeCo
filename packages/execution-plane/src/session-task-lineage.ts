import type { RunRecord, RunStore } from '@keeco/agent-runtime/portable';

export type TaskEvidenceQuery = (
  sql: string,
  params: unknown[]
) => Promise<{ rows: Record<string, unknown>[] }>;

/** Follow the Session owner's accepted question answers and human retries, rechecking
 * membership, stop epoch and the original subject at every step. */
export async function readSessionTaskLineage(
  destination: RunRecord,
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  query: TaskEvidenceQuery,
  sqlite = false
): Promise<RunRecord[]> {
  const json = (column: string, key: string) =>
    sqlite ? `json_extract(${column},'$.${key}')` : `${column}->>'${key}'`;
  const principal = destination.input.principal,
    context = destination.input.sessionContext;
  if (
    !principal ||
    principal.subject.kind !== 'user' ||
    principal.delegatedBy ||
    !context ||
    context.parentRunId ||
    destination.input.context ||
    destination.status !== 'running'
  )
    return [];
  const result: RunRecord[] = [],
    seen = new Set<string>();
  let run: RunRecord | null = destination;
  const recovered = new Set<string>();
  while (run && result.length < 64) {
    const current = run.input.sessionContext;
    if (
      seen.has(run.id) ||
      !current ||
      current.parentRunId ||
      run.barrier.active ||
      run.tenantId !== destination.tenantId ||
      run.workspaceId !== destination.workspaceId ||
      current.sessionId !== context.sessionId ||
      run.sessionStopEpoch !== destination.sessionStopEpoch ||
      run.input.principal?.subject.id !== principal.subject.id ||
      run.input.principal?.subject.kind !== 'user' ||
      run.input.principal?.delegatedBy ||
      (run.id !== destination.id &&
        run.status !== 'succeeded' &&
        !(run.status === 'failed' && recovered.has(run.id))) ||
      !(await runs.revalidateSessionRun?.(run.id))?.ok
    )
      return [];
    seen.add(run.id);
    result.push(run);
    if (!current.continuationRunId) return result;
    // The input and answered question are durable Session authority, not model text or history.
    const proof = await query(
      `SELECT i.id FROM session_inputs i JOIN session_questions q
      ON q.session_id=i.session_id AND q.tenant_id=i.tenant_id AND q.question_id=${json('i.content', 'questionId')}
      WHERE i.session_id=$1 AND i.tenant_id=$2 AND i.actor_type='service' AND i.actor_id='delegation'
      AND ${json('i.authority_ceiling', 'continuationRunId')}=$3
      AND (q.asked_by_run=$3 OR (q.asked_by_run IS NULL AND EXISTS (
        SELECT 1 FROM session_inputs source WHERE source.tenant_id=q.tenant_id
        AND source.session_id=q.session_id AND source.input_seq=q.source_input_seq
        AND ${json('source.claim', 'claimedByRun')}=$3)))
      AND q.status='answered' AND q.follow_up_requested=${sqlite ? '1' : 'true'}
      AND (q.follow_up_input_id IS NULL OR q.follow_up_input_id=i.id)
      AND ${json('i.claim', 'claimedByRun')}=$4`,
      [context.sessionId, destination.tenantId, current.continuationRunId, run.id]
    );
    if (proof.rows.length !== 1) {
      const recovery = await query(
        `SELECT i.id FROM session_inputs i WHERE i.session_id=$1 AND i.tenant_id=$2
        AND i.actor_type='human' AND i.actor_id=$5
        AND ${json('i.authority_ceiling', 'recoveryRunId')}=$3
        AND ${json('i.authority_ceiling', 'continuationRunId')}=$3
        AND ${json('i.claim', 'claimedByRun')}=$4`,
        [
          context.sessionId,
          destination.tenantId,
          current.continuationRunId,
          run.id,
          principal.subject.id
        ]
      );
      if (recovery.rows.length !== 1) return [];
      recovered.add(current.continuationRunId);
    }
    const prior: RunRecord | null = await runs.getRun(current.continuationRunId);
    if (
      !prior ||
      (prior.input.sessionContext?.answeringInputSeq ?? Infinity) >=
        (current.answeringInputSeq ?? 0)
    )
      return [];
    run = prior;
  }
  return [];
}
