import type { RunRecord } from '@keeco/agent-runtime';
import { externalAgentNames, externalSessionActivityAction } from '@keeco/contracts';
import type { SessionStore } from '@keeco/session';
import type { StoredExternalActivity } from './store.js';

/** Projects persisted peer facts into the existing shared Session vocabulary. */
export async function projectExternalActivity(
  store: Pick<SessionStore, 'appendEvents'>,
  scope: { tenantId: string },
  activity: StoredExternalActivity,
  run?: RunRecord
): Promise<void> {
  if (
    run &&
    (run.tenantId !== scope.tenantId ||
      run.input.sessionContext?.sessionId !== activity.sessionId ||
      run.runRole === 'child')
  )
    throw new Error('external_agent_presentation_scope');
  const value = activity.value;
  const provider = activity.provider ?? 'codex';
  const toolActivity = externalSessionActivityAction(value.toolType);
  const type =
    value.kind === 'turn'
      ? 'external.turn.updated'
      : value.kind === 'tool'
        ? 'call.updated'
        : value.kind === 'plan'
          ? 'plan.updated'
          : value.kind === 'input'
            ? 'history.user_message'
            : 'external.message.updated';
  // Source eventId is an idempotency marker; item identity is the owner's UUID v7.
  const eventId = `external-presentation:${activity.id}:${activity.revision}`;
  const provenance = {
    provider,
    displayName: externalAgentNames[provider],
    threadId: value.threadId,
    turnId: value.turnId,
    itemRef: value.itemRef,
    evidence: value.evidence ?? 'external-agent-reported'
  };
  await store.appendEvents(scope, activity.sessionId, [
    {
      eventId,
      type,
      source: { kind: run ? 'run' : 'session', id: run?.id ?? activity.sessionId, eventId },
      actor: { type: 'service', id: 'external-agent-presentation' },
      itemId: activity.id,
      payload: {
        ...(run
          ? {
              runId: run.id,
              sourceInputSeq: run.input.sessionContext?.sourceInputSeq ?? null,
              answeringInputSeq: run.input.sessionContext?.answeringInputSeq ?? null
            }
          : { historical: true, historicalAt: activity.createdAt }),
        externalActivity: provenance,
        externalRevision: activity.revision,
        phase: value.phase ?? null,
        status: value.status,
        externalKind: value.kind,
        ...(value.result ? { externalResult: value.result } : {}),
        ...(value.kind === 'turn'
          ? { externalTurn: true, observation: value.observation ?? 'current' }
          : {}),
        timelineAt: activity.createdAt,
        truncated: value.truncated ?? false,
        ...(value.kind === 'reasoning'
          ? { reasoning: value.text ?? '', text: '' }
          : value.kind !== 'tool'
            ? { text: value.text ?? '' }
            : {}),
        ...(value.kind === 'plan' ? { steps: value.steps ?? [] } : {}),
        ...(value.kind === 'tool'
          ? {
              tool: `external.${provider}.${value.toolType ?? 'tool'}`,
              ...(toolActivity ? { toolActivity } : {}),
              toolDisplay: {
                provider: externalAgentNames[provider],
                operation: value.title ?? '工具活动'
              },
              detail: JSON.stringify({
                kind: 'tool',
                parameters: value.input ?? '',
                output: value.output ?? '',
                provenance: value.evidence ?? 'external-agent-reported',
                truncated: value.truncated ?? false
              })
            }
          : {}),
        interrupted: ['failed', 'canceled', 'unknown'].includes(value.status)
      },
      occurredAt: new Date(activity.createdAt)
    }
  ]);
}
