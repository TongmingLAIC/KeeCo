import type { SessionStore } from '@keeco/plugins/sessions';

/** One reduction of model context, as the session timeline and monitoring see it. */
export interface ContextCompactionProgress {
  cycleId: string;
  scope: 'run' | 'session';
  tenantId: string;
  sessionId: string | null;
  runId: string | null;
  trigger: 'pressure' | 'overflow' | 'manual';
  phase: 'started' | 'progress' | 'finished';
  /** Set when finished. A skip leaves the original history in use. */
  outcome?: 'compacted' | 'pruned' | 'skipped' | 'failed';
  reason?: string;
  sourceBytes: number;
  resultBytes?: number;
  parts: number;
  completedParts: number;
}

export type ContextCompactionObserver = (progress: ContextCompactionProgress) => unknown;

/** Reporting is advisory: it keeps its order but can neither fail nor delay a reduction. */
export function compactionProgressSink(observe: ContextCompactionObserver | undefined) {
  let queue: Promise<unknown> = Promise.resolve();
  return (progress: ContextCompactionProgress) => {
    if (!observe) return;
    queue = queue.then(() => observe(progress)).catch(() => {});
  };
}

const kilobytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

export function compactionProgressTitle(progress: ContextCompactionProgress): string {
  if (progress.phase !== 'finished')
    return progress.parts > 1
      ? `正在整理上下文（${progress.completedParts}/${progress.parts}）`
      : '正在整理上下文';
  if (progress.outcome === 'compacted' || progress.outcome === 'pruned')
    return progress.resultBytes === undefined
      ? '已整理上下文'
      : `已整理上下文（${kilobytes(progress.sourceBytes)} → ${kilobytes(progress.resultBytes)}）`;
  return progress.outcome === 'failed' ? '上下文整理未完成' : '本次未整理上下文';
}

/** Writes each reduction as one timeline row that its later phases update in place.
 * The row carries sizes and outcome only, never history or summary text. */
export function sessionCompactionEvents(
  store: Pick<SessionStore, 'appendEvents'>
): ContextCompactionObserver {
  return async (progress) => {
    if (!progress.sessionId) return;
    const eventId = `context-compaction:${progress.cycleId}:${progress.phase}:${progress.completedParts}`;
    await store.appendEvents({ tenantId: progress.tenantId }, progress.sessionId, [
      {
        eventId,
        type: 'context.compaction',
        source: progress.runId
          ? { kind: 'run', id: progress.runId, eventId }
          : { kind: 'session', id: progress.sessionId, eventId },
        actor: { type: 'service', id: 'context-compaction' },
        itemId: `context-compaction:${progress.cycleId}`,
        payload: {
          ...(progress.runId ? { runId: progress.runId } : {}),
          title: compactionProgressTitle(progress),
          status:
            progress.phase !== 'finished'
              ? 'running'
              : progress.outcome === 'failed'
                ? 'failed'
                : 'succeeded',
          compaction: {
            scope: progress.scope,
            trigger: progress.trigger,
            phase: progress.phase,
            ...(progress.outcome ? { outcome: progress.outcome } : {}),
            ...(progress.reason ? { reason: progress.reason } : {}),
            sourceBytes: progress.sourceBytes,
            ...(progress.resultBytes === undefined ? {} : { resultBytes: progress.resultBytes }),
            parts: progress.parts,
            completedParts: progress.completedParts
          }
        },
        occurredAt: new Date()
      }
    ]);
  };
}
