import { isDeepStrictEqual } from 'node:util';
import {
  sessionToolEvidence,
  type RunHistoryScope,
  type RunHistorySource,
  type RunStore,
  type SessionToolEvidence,
  type WorkingRunIdentity
} from '@keeco/agent-runtime';
import type { OfficeWorkingResources, OfficeWorkingResourceSource } from './working-context.js';
import { isOfficeCommittedTool, officeReceipt } from './history.js';

/** Proves earlier results of the conversation again before it returns them. */
export interface SessionHistoryReader {
  readMany(
    run: RunHistorySource,
    references: readonly { reference: string; digest: string }[],
    signal?: AbortSignal
  ): Promise<(SessionToolEvidence | null)[]>;
}

/** A shared eight-resource budget. Current receipts win; history only fills unused slots.
 * The sealed snapshot locates evidence, but never replaces current Session/resource authorization. */
export function sessionOfficeWorkingResourceSource(
  current: OfficeWorkingResourceSource,
  runs: Pick<RunStore, 'getHistorySource' | 'getRunHistoryScope'>,
  history: SessionHistoryReader
): OfficeWorkingResourceSource {
  function checked<T extends RunHistoryScope | RunHistorySource>(
    run: WorkingRunIdentity,
    source: T | null
  ) {
    const context = run.input.sessionContext;
    if (
      !source ||
      source.id !== run.id ||
      source.tenantId !== run.tenantId ||
      source.workspaceId !== run.workspaceId ||
      !isDeepStrictEqual(source.input.principal, run.input.principal) ||
      !isDeepStrictEqual(source.binding?.principal, run.binding?.principal) ||
      !context ||
      !source.input.sessionContext ||
      Object.entries(context).some(
        ([key, value]) =>
          !isDeepStrictEqual(value, source.input.sessionContext![key as keyof typeof context])
      )
    )
      throw new Error('office_history_resources_context_changed');
    return source;
  }
  return {
    async read(run, signal) {
      signal?.throwIfAborted();
      const live = await current.read(run, signal);
      if (!live || live.totalResources >= 8) return live;
      if (live.totalResources !== live.resources.length)
        throw new Error('office_history_resources_incomplete');
      if (!runs.getHistorySource) throw new Error('office_history_resources_source_unavailable');
      if (runs.getRunHistoryScope) {
        const scope = checked(run, await runs.getRunHistoryScope(run.id));
        if (!scope.input.sessionContext!.sections.some(({ role }) => role === 'notice'))
          return live;
      }
      const source = checked(run, await runs.getHistorySource(run.id));
      if (!source.binding?.tools.some((tool) => isOfficeCommittedTool(tool.capability)))
        return live;
      const liveIds = new Set(live.resources.map((item) => item.documentId));
      const latest = new Map<string, ReturnType<typeof sessionToolEvidence>[number]>();
      for (const item of sessionToolEvidence(source.input.sessionContext!.sections)) {
        const receipt = officeReceipt(item);
        if (item.runId === run.id || !receipt || liveIds.has(String(receipt.result.documentId)))
          continue;
        const documentId = String(receipt.result.documentId);
        latest.delete(documentId);
        latest.set(documentId, item);
      }
      const candidates = [...latest.values()];
      if (!candidates.length) return live;
      // Verify the latest observation of every matched document before exposing its count. Denied
      // evidence is not treated as an empty result, or silently replaced by an older call.
      const verified = await history.readMany(source, candidates, signal);
      if (verified.length !== candidates.length)
        throw new Error('office_history_resources_incomplete');
      const selected = new Map<string, OfficeWorkingResources['resources'][number]>();
      for (const [index, item] of verified.entries()) {
        if (item === null) continue; // Explicitly unsupported domain protocol.
        if (!isDeepStrictEqual(item, candidates[index]))
          throw new Error('office_history_resources_evidence_mismatch');
        const receipt = officeReceipt(item);
        if (!receipt) throw new Error('office_history_resources_evidence_mismatch');
        const documentId = String(receipt.result.documentId);
        // Snapshot order is the Session owner's order, not a fabricated receipt timestamp.
        selected.delete(documentId);
        selected.set(documentId, {
          callId: item.callId,
          operation: receipt.invocation
            .operation as OfficeWorkingResources['resources'][number]['operation'],
          documentId,
          version: Number(receipt.result.version),
          digest: String(receipt.result.digest),
          recordedAt: null,
          source: { runId: item.runId, reference: item.reference, digest: item.digest }
        });
      }
      // Session input snapshots may change independently of the small Run identity.
      if (!isDeepStrictEqual(source, checked(run, await runs.getHistorySource(run.id))))
        throw new Error('office_history_resources_context_changed');
      signal?.throwIfAborted();
      return {
        coverage: 'current-run-and-sealed-session-office-receipts',
        totalResources: live.totalResources + selected.size,
        resources: [
          ...live.resources,
          ...[...selected.values()].reverse().slice(0, 8 - live.resources.length)
        ]
      };
    }
  };
}
