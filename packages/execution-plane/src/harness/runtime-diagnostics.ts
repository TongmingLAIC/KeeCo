import type { Session } from '@keeco/harness/runtime/session';
import type { TokenUsage } from '@keeco/harness/runtime/types';
import { lastAssistantStreamChunk } from '@keeco/harness/runtime/models';
import type { NativeCompactionResult } from './run-compaction.js';

/** A read projection of existing facts. No billing, permissions or completion authority.
 * Only this runtime session is covered; child runs and gateway-only calls need their own owners. */
export function runtimePolicyDiagnostics(session: Session) {
  const events = session.workingEvents();
  const seen = new Set<string>();
  const model = {
    requests: 0,
    reportedUsageRequests: 0,
    missingUsageRequests: 0,
    reportedInputTokens: 0,
    reportedOutputTokens: 0
  };
  const add = (usage?: TokenUsage) => {
    model.requests++;
    if (!usage) {
      model.missingUsageRequests++;
      return;
    }
    model.reportedUsageRequests++;
    model.reportedInputTokens += usage.inputTokens;
    model.reportedOutputTokens += usage.outputTokens;
  };
  const compactions: NativeCompactionResult[] = [];
  const decisions = { resolved: 0, failed: 0, pending: 0, applied: 0, blocked: 0 };
  const decisionStates = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'assistant/message' && !seen.has(event.data.message.id)) {
      seen.add(event.data.message.id);
      add(event.data.usage);
    } else if (event.type === 'assistant/attempt') {
      add(lastAssistantStreamChunk(event.data.stream, 'usage')?.usage);
    } else if (event.type === 'compaction/result') compactions.push(event.data);
    else if (event.type === 'decision/requested') decisionStates.set(event.data.id, 'pending');
    else if (event.type === 'decision/resolved') {
      const outcome = event.data.outcome;
      decisionStates.set(event.data.id, outcome.status);
      if (outcome.status === 'resolved' && outcome.choice === 'block') decisions.blocked++;
    } else if (event.type === 'decision/applied' || event.type === 'decision/consumed')
      decisions.applied++;
  }
  for (const status of decisionStates.values()) {
    if (status === 'resolved' || status === 'answered') decisions.resolved++;
    else if (status === 'pending') decisions.pending++;
    else decisions.failed++;
  }
  return {
    scope: 'runtime-session' as const,
    model,
    // These IDs join the authoritative usage owner. No receipt means unknown, never zero cost.
    summaryRequestIds: [...new Set(compactions.flatMap((entry) => entry.auditRequestIds))],
    compaction: {
      attempts: compactions.length,
      pruned: compactions.filter((entry) => entry.reason === 'pruned').length,
      committed: compactions.filter((entry) => entry.reason === 'committed').length,
      timedOut: compactions.filter((entry) => entry.reason === 'timeout').length,
      elapsedMs: compactions.reduce((sum, entry) => sum + entry.elapsedMs, 0),
      policies: [
        ...new Map(
          compactions.flatMap((entry) =>
            entry.policy
              ? [
                  [
                    JSON.stringify([entry.policy.id, entry.policy.version]),
                    { id: entry.policy.id, version: entry.policy.version }
                  ] as const
                ]
              : []
          )
        ).values()
      ]
    },
    decisions
  };
}
