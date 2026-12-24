import { isDataSourceCandidate } from './local-data-model-sources.js';
import { isDeepStrictEqual } from 'node:util';
import type { AgentInputGuard } from '@keeco/agent-context';
import {
  sectionsWithoutWithheld,
  sessionToolEvidence,
  type RunStore,
  type RunRecord
} from '@keeco/agent-runtime';
import {
  authorizeSessionEvidenceCopy,
  readDomainHistoryRun,
  type SessionEvidenceLineagePorts,
  type SessionEvidenceReader
} from '@keeco/execution-plane';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const authority = (run: RunRecord) => ({
  id: run.id,
  tenantId: run.tenantId,
  workspaceId: run.workspaceId,
  status: run.status,
  binding: run.binding,
  principal: run.input.principal,
  session: run.input.sessionContext,
  reference: run.input.context,
  executionKind: run.executionKind,
  leaseGeneration: run.leaseGeneration,
  barrier: run.barrier
});

/** Validate the server-sealed historical Data receipts, including the native
 * text container. Current tool messages retain their original ledger validator.
 * The reader must route Data to its original resource owners; unsupported
 * evidence is refused, never promoted by the existence of a Session snapshot. */
export function dataHistoryInputGuard(
  runs: Pick<RunStore, 'getRun' | 'getRunHistoryScope' | 'revalidateSessionRun'>,
  history: () =>
    | (Pick<SessionEvidenceReader, 'readMany'> &
        Partial<Pick<SessionEvidenceReader, 'readSummarySources'>>)
    | undefined,
  lineage?: SessionEvidenceLineagePorts
): AgentInputGuard {
  return {
    id: 'keeco.data-history-input',
    version: '1',
    async validate(request) {
      const live = await readDomainHistoryRun(runs, request, 'data_history_context_mismatch');
      if (!live) return;
      const { run, session } = live;
      const sections = sectionsWithoutWithheld(session.sections, request.withheldHistory);
      const summaries = sections.filter((section) => section.role === 'summary');
      const historical = sessionToolEvidence(sections);
      const selected = historical.filter((entry) => isDataSourceCandidate(entry.tool));
      const copies = historical.filter((entry) =>
        ['agent.result', 'session.evidence.read'].includes(entry.tool)
      );
      // A known incomplete receipt cannot fall back to unvalidated notice text.
      // Human input is never interpreted as a receipt or a permission grant.
      for (const section of sections) {
        if (section.role !== 'notice') continue;
        let wrapper: unknown, trace: unknown;
        try {
          wrapper = JSON.parse(section.text);
          if (record(wrapper))
            trace = typeof wrapper.trace === 'string' ? JSON.parse(wrapper.trace) : wrapper.trace;
        } catch {
          continue;
        }
        if (
          record(wrapper) &&
          record(trace) &&
          typeof trace.tool === 'string' &&
          (isDataSourceCandidate(trace.tool) ||
            ['agent.result', 'session.evidence.read'].includes(trace.tool)) &&
          !historical.some(
            (entry) =>
              entry.reference === wrapper.traceReference &&
              entry.runId === trace.runId &&
              entry.callId === trace.callId &&
              entry.tool === trace.tool
          )
        )
          throw new Error('data_history_evidence_unverifiable');
      }
      if (!selected.length && !copies.length && !summaries.length) return;
      const expected = structuredClone(authority(run));
      if ([...selected, ...copies].some((entry) => entry.runId === run.id))
        throw new Error('data_history_origin_invalid');
      if (!(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      const reader = history();
      if (!reader) throw new Error('data_history_source_unavailable');
      const validateSummaries = async () => {
        for (const summary of summaries) {
          if (!reader.readSummarySources) throw new Error('data_history_source_unavailable');
          // The reader authenticates the original summary item and recursively
          // checks its tool sources. Summary text or a stored digest is not a grant.
          await reader.readSummarySources(
            run,
            summary,
            (tool) =>
              isDataSourceCandidate(tool) ||
              ['agent.result', 'session.evidence.read'].includes(tool),
            request.signal
          );
          if (history() !== reader) throw new Error('data_history_source_unavailable');
        }
      };
      await validateSummaries();
      for (const copy of copies) {
        if (!lineage || !Object.is(lineage.reader(), reader))
          throw new Error('data_history_source_unavailable');
        // Classify through the original ledger, never the copy's claimed tool.
        // A recognized Data copy then also proves its own Session item below.
        const decision = await authorizeSessionEvidenceCopy(
          run,
          copy,
          lineage,
          (tool) => isDataSourceCandidate(tool),
          request.signal
        );
        if (!Object.is(lineage.reader(), reader))
          throw new Error('data_history_source_unavailable');
        if (decision === true) selected.push(copy);
        else if (decision !== 'unsupported') throw new Error('data_history_source_unavailable');
      }
      const checked = await reader.readMany(
        run,
        selected.map(({ reference, digest }) => ({ reference, digest })),
        request.signal
      );
      if (
        history() !== reader ||
        checked.length !== selected.length ||
        checked.some((entry, index) =>
          entry
            ? !isDeepStrictEqual(entry, selected[index])
            : !selected[index]!.tool.startsWith('app.')
        )
      )
        throw new Error('data_history_source_unavailable');
      // app.* is only a routing candidate. The original reader authenticates
      // its ledger and asks Data's package owner to classify it. A null result
      // means unsupported by the source owners, not a denied Data read (which
      // throws). Leave another App's history to its own guard, just as for the
      // unsupported copied receipts above. Never do this for legacy data.*.
      // Later source reads must not leave an earlier derived summary authorized
      // only by its initial check. A lone summary has no later source to cross.
      if (summaries.length && (selected.length || copies.length || summaries.length > 1))
        await validateSummaries();
      const current = await runs.getRun(run.id);
      if (!current || !isDeepStrictEqual(authority(current), expected))
        throw new Error('data_history_context_changed');
      if (!(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      request.signal?.throwIfAborted();
    }
  };
}
