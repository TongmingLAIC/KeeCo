import {
  GOAL_COMPLETION_DECISION,
  TOOL_EXECUTION_DECISION,
  goalReviewChoices,
  toolReviewChoices,
  type MonitorDecision,
  type MonitorDecisionCount
} from '@keeco/contracts';
import type { MonitorRunRecord } from '@keeco/monitor';
import { audienceOfRole, contentVisible } from '@keeco/session';
import type { EngineValue, StorageEngine } from '@keeco/storage';

type Row = Record<string, EngineValue>;

const trusted = `e.type='decision.recorded' AND e.source_kind='run'
  AND e.actor_type='service' AND e.actor_id='run-projection'
  AND e.payload->>'runId'=e.source_id AND e.item_id='decision:'||(e.payload->'decision'->>'id')`;

// Keep the question, model answer and arbitrary plugin choices inside the store.
export const decisionColumns = `
  CASE WHEN ${trusted} THEN e.payload->'decision'->>'status' END AS decision_status,
  CASE WHEN e.type='decision.recorded' THEN e.payload->'decision'->>'point' END AS decision_point,
  CASE WHEN e.type='decision.recorded' THEN e.payload->'decision'->>'providerKind' END AS decision_provider,
  CASE WHEN e.type='decision.recorded' AND e.payload->'decisionMetrics'->>'model'='jev'
       THEN 'jev' END AS decision_model,
  CASE WHEN e.type='decision.recorded' THEN e.payload->'decisionMetrics'->>'mode' END AS decision_mode,
  CASE WHEN e.type='decision.recorded' THEN e.payload->'decisionMetrics'->>'reason' END AS decision_reason,
  CASE WHEN e.type='decision.recorded' THEN e.payload->'decisionMetrics'->>'selected' END AS decision_selected,
  CASE WHEN e.type='decision.recorded' THEN e.payload->'decisionMetrics'->>'suggested' END AS decision_suggested,
  CASE WHEN ${trusted} AND e.payload->'decision'->>'point'='${TOOL_EXECUTION_DECISION}'
         AND e.payload->'decision'->>'choice' IN ('${toolReviewChoices.join("','")}')
       THEN e.payload->'decision'->>'choice' END AS decision_review,
  CASE WHEN ${trusted} AND e.payload->'decision'->>'point'='${GOAL_COMPLETION_DECISION}'
         AND e.payload->'decision'->>'choice' IN ('${goalReviewChoices.join("','")}')
       THEN e.payload->'decision'->>'choice' END AS decision_verdict`;

// The original model and the decision share one call when classification falls back.
export const workflowDecisions = `
  SELECT legacy.run_id,legacy.id,legacy.created_at,
    CASE WHEN legacy.result->'decision'->>'provider'='jev' THEN 'jev' ELSE 'other' END AS provider,
    CASE
      WHEN legacy.result->'decision'->>'fallback' IN ('uncertain','cooldown','invalid','timeout','unavailable')
        AND legacy.result->'decision'->'selected' IS NULL
        THEN legacy.result->'decision'->>'fallback'
      WHEN legacy.result->'decision'->'fallback' IS NULL AND legacy.result->'content' IS NULL
        AND legacy.result->'toolCalls' IS NULL
        AND SUBSTR(CAST(legacy.result->'decision'->'selected' AS TEXT),1,1)='"'
        AND LENGTH(legacy.result->'decision'->>'selected')>0 THEN 'adopted'
    END AS outcome
  FROM agent_calls legacy JOIN admitted a ON a.id=legacy.run_id
  WHERE legacy.kind='model' AND legacy.capability_id='model.generate'
    AND legacy.status='succeeded' AND CAST(legacy.input->'graphRequest'->'intentDetector' AS TEXT)='true'
    AND legacy.result->'decision'->>'point'='workflow.intent'`;

const points = [
  'session.read-sources',
  'session.capabilities',
  'session.context',
  'session.delegation',
  'workflow.intent',
  TOOL_EXECUTION_DECISION,
  GOAL_COMPLETION_DECISION
] as const;
function pick<const T extends string>(value: EngineValue | undefined, choices: readonly T[]) {
  return choices.find((item) => item === value);
}
function count(value: EngineValue | undefined) {
  if (value != null && Number.isSafeInteger(Number(value)) && Number(value) >= 0)
    return Number(value);
}

export function monitorDecision(row: Row): MonitorDecision | undefined {
  if (row.workflow_decision != null) {
    const provider = row.workflow_provider === 'jev' ? 'jev' : 'other';
    const point = 'workflow.intent';
    if (row.workflow_decision === 'adopted')
      return { point, provider, status: 'applied', disposition: 'adopted', selected: 1 };
    const reason = pick(row.workflow_decision, [
      'uncertain',
      'cooldown',
      'invalid',
      'timeout',
      'unavailable'
    ]);
    if (!reason) return;
    return {
      point,
      provider,
      reason,
      status: reason === 'uncertain' || reason === 'cooldown' ? 'abstained' : 'failed',
      disposition: reason === 'cooldown' ? 'cooldown' : 'fallback'
    };
  }
  const status = pick(row.decision_status, [
    'applied',
    'resolved',
    'failed',
    'abstained',
    'expired',
    'cancelled'
  ]);
  if (!status) return;
  const point = pick(row.decision_point, points) ?? 'other';
  const provider =
    pick(row.decision_model ?? row.decision_provider, [
      'jev',
      'llm',
      'human',
      'specialized',
      'learned',
      'rule'
    ]) ?? 'other';
  const reason = pick(row.decision_reason, ['timeout', 'unavailable', 'invalid', 'cooldown']);
  const review = point === TOOL_EXECUTION_DECISION && pick(row.decision_review, toolReviewChoices);
  const verdict =
    point === GOAL_COMPLETION_DECISION && pick(row.decision_verdict, goalReviewChoices);
  const suggested = count(row.decision_suggested);
  const selected = count(row.decision_selected);
  const disposition =
    status === 'cancelled'
      ? 'cancelled'
      : reason === 'cooldown'
        ? 'cooldown'
        : row.decision_mode === 'shadow'
          ? 'shadow'
          : status === 'applied'
            ? selected === 0
              ? 'unchanged'
              : 'adopted'
            : status === 'resolved'
              ? 'unapplied'
              : 'fallback';
  return {
    point,
    provider,
    disposition,
    status,
    ...(reason && { reason }),
    ...(review && { review }),
    ...(verdict && { verdict }),
    ...(suggested !== undefined && { suggested }),
    ...(selected !== undefined && { selected })
  };
}

function add(run: MonitorRunRecord, decision: MonitorDecision, count = 1) {
  const rows: MonitorDecisionCount[] = (run.decisions ??= []);
  const { point, disposition } = decision;
  const found = rows.find((entry) => entry.point === point && entry.disposition === disposition);
  if (found) found.count += count;
  else rows.push({ point, disposition, count });
}

export async function readDecisionCounts(
  engine: StorageEngine,
  headers: Row[],
  runs: Map<string, MonitorRunRecord>,
  limit: number
) {
  const admitted = new Map(headers.map((row) => [String(row.id), row]));
  const ids = [...admitted.keys()];
  const { rows } = await engine.query(
    `
    WITH decisions AS (
      SELECT r.id AS run_id, e.audience, e.seq,
             CAST(e.payload->'sourceInputSeq' AS TEXT) AS input_seq,
             ROW_NUMBER() OVER (PARTITION BY r.id,e.item_id ORDER BY e.seq DESC) AS revision,
             ${decisionColumns}
        FROM agent_runs r JOIN session_events e ON e.session_id=r.session_id AND e.source_id=r.id
        WHERE r.id IN (${ids.map(() => '?')}) AND ${trusted}
    ), receipts AS (
      SELECT decisions.*, ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY seq) AS ordinal
      FROM decisions WHERE revision=1
    )
    SELECT * FROM receipts WHERE ordinal<=?`,
    [...ids, limit + 1]
  );
  for (const row of rows) {
    const id = String(row.run_id);
    const header = admitted.get(id)!;
    const audience = pick(row.audience, ['members', 'editors', 'owner']);
    const seq = row.input_seq == null ? null : JSON.parse(String(row.input_seq));
    if (
      !audience ||
      !contentVisible(
        {
          audience: audienceOfRole(String(header.role)),
          historyFromInputSeq: Number(header.history_start)
        },
        audience,
        Number.isSafeInteger(seq) ? seq : null
      )
    )
      continue;
    const record = runs.get(id)!;
    if (Number(row.ordinal) > limit) {
      record.partial = true;
      continue;
    }
    const decision = monitorDecision(row);
    if (decision) add(record, decision);
  }
  const graph = await engine.query(
    `WITH admitted AS (SELECT id FROM agent_runs WHERE id IN (${ids.map(() => '?').join(',')})),
      workflow AS (${workflowDecisions})
    SELECT run_id, outcome AS workflow_decision, COUNT(*) AS n FROM workflow
    WHERE outcome IS NOT NULL GROUP BY run_id, outcome`,
    ids
  );
  for (const row of graph.rows) {
    const decision = monitorDecision(row);
    if (decision) add(runs.get(String(row.run_id))!, decision, Number(row.n));
  }
}
