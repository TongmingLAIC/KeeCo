import type { SessionSubmissionAccepted } from '@keeco/contracts';

// Browser-clock measurements stay in the sending window and never affect server metrics.
type Sample = { sessionId: string; runId?: string; startedAt: number; visibleMs?: number };
const samples = new Map<string, Sample>();

export function trackMonitorSubmission(
  receipt: Pick<SessionSubmissionAccepted, 'sessionId' | 'inputId' | 'runId'>,
  startedAt: number
) {
  if (!receipt.inputId || !receipt.sessionId || samples.has(receipt.inputId)) return;
  samples.set(receipt.inputId, {
    sessionId: receipt.sessionId,
    ...(receipt.runId ? { runId: receipt.runId } : {}),
    startedAt
  });
  if (samples.size > 256) samples.delete(samples.keys().next().value!);
}

export function bindMonitorRun(sessionId: string | undefined, inputId: string, runId: string) {
  const sample = samples.get(inputId);
  if (sample && sample.sessionId === sessionId) sample.runId ??= runId;
}

export function observeMonitorReply(sessionId: string | undefined, runId: string | undefined) {
  if (!sessionId || !runId || !samples.size || typeof requestAnimationFrame !== 'function') return;
  const frame = requestAnimationFrame(() => {
    if (document.visibilityState !== 'visible') return;
    for (const sample of samples.values()) {
      if (sample.sessionId === sessionId && sample.runId === runId)
        sample.visibleMs ??= Math.max(0, Math.round(performance.now() - sample.startedAt));
    }
  });
  return () => cancelAnimationFrame(frame);
}

export function monitorDeliveryMs(sessionId: string, runId: string): number | undefined {
  for (const sample of samples.values()) {
    if (sample.sessionId === sessionId && sample.runId === runId) return sample.visibleMs;
  }
  return undefined;
}

export const deliveryObserver = {
  onSubmit: trackMonitorSubmission,
  onRun: bindMonitorRun,
  onReply: observeMonitorReply
};
