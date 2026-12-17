import type { RunRecord } from '@keeco/agent-runtime';
import { readSessionDecisions } from '@keeco/harness';
import type { Agent } from '@keeco/harness/runtime/agent';
import type { SessionStore } from '@keeco/plugins/sessions';

function reasonCategory(reason: string) {
  if (reason === 'decision_monitor_cooldown') return 'cooldown';
  if (reason === 'decision_timed_out') return 'timeout';
  if (reason.startsWith('decision_invalid_') || reason === 'decision_answer_mismatch')
    return 'invalid';
  if (reason === 'decision_unavailable' || reason.startsWith('decision_provider_'))
    return 'unavailable';
  return;
}

/** Project existing Harness decisions into their run's ordinary process history.
 * This is a read projection: it neither evaluates policies nor changes execution.
 */
export async function recordSessionDecisions(
  store: Pick<SessionStore, 'appendEvents'>,
  run: Pick<RunRecord, 'id' | 'tenantId' | 'input'>,
  agent: Agent
): Promise<void> {
  const context = run.input.sessionContext;
  if (!context) return;
  for (const record of readSessionDecisions(agent.ctx, agent.session)) {
    if (!record.outcome || record.outcome.status === 'pending') continue;
    const status =
      record.applied || record.consumed
        ? 'applied'
        : record.outcome.status === 'answered'
          ? 'resolved'
          : record.outcome.status;
    const eventId = `decision:${record.id}:${status}`;
    const protocol = record.model?.protocol;
    const reason = 'reason' in record.outcome ? reasonCategory(record.outcome.reason) : undefined;
    await store.appendEvents({ tenantId: run.tenantId }, context.sessionId, [
      {
        eventId,
        type: 'decision.recorded',
        source: { kind: 'run', id: run.id, eventId },
        actor: { type: 'service', id: 'run-projection' },
        itemId: `decision:${record.id}`,
        payload: {
          runId: run.id,
          sourceInputSeq: context.sourceInputSeq ?? null,
          answeringInputSeq: context.answeringInputSeq ?? null,
          timelineAt: record.requestedAt,
          decisionMetrics: {
            mode: record.binding.policy.mode,
            ...(protocol === 'novita.decision' || protocol === 'typesafe.system-one'
              ? { model: 'jev' }
              : {}),
            ...(record.outcome.status === 'answered'
              ? { suggested: record.outcome.suggestions.length }
              : {}),
            ...(record.consumed ? { selected: record.consumed.selected.length } : {}),
            ...(reason ? { reason } : {})
          },
          decision: {
            id: record.id,
            point: record.request.point,
            providerKind: record.providerKind,
            choice:
              record.applied?.choice ??
              (record.outcome?.status === 'resolved' ? record.outcome.choice : null),
            status
          }
        },
        occurredAt: new Date(record.requestedAt)
      }
    ]);
  }
}
