import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import type { DocumentStore } from '@keeco/document';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import { isOfficePreviewTool } from '@keeco/plugins/composition/libraries/documents/host/history-tools';
import { officeEvidenceAuthorizer, isOfficeCommittedTool } from './office-history-context.js';
import type { RunEvidenceAuthorizer } from './run-evidence.js';
export type { RunEvidenceAuthorizer } from './run-evidence.js';

/** No authorization cache: every page must still refer to the same accessible revision. */
export function officeRunEvidenceAuthorizer(
  pool: Pool | null,
  documents: Pick<DocumentStore, 'readRevisionMetadata' | 'readRevisionMetadataMany'>,
  runs: Pick<RunStore, 'getRun' | 'getHistorySource' | 'readToolEvidence' | 'revalidateSessionRun'>,
  source?: ReturnType<typeof officeEvidenceAuthorizer>
): RunEvidenceAuthorizer {
  const authorizeSource =
    source ?? officeEvidenceAuthorizer(pool, documents, undefined, undefined, runs);
  const authority = (run: RunRecord) => ({
    id: run.id,
    tenantId: run.tenantId,
    workspaceId: run.workspaceId,
    status: run.status,
    executionKind: run.executionKind,
    leaseGeneration: run.leaseGeneration,
    binding: run.binding,
    principal: run.input.principal,
    session: run.input.sessionContext
  });
  return {
    async authorize(run, evidence, signal) {
      signal?.throwIfAborted();
      const expectedAuthority = structuredClone(authority(run));
      const principal = run.input.principal;
      if (
        (!isOfficeCommittedTool(evidence.tool) && !isOfficePreviewTool(evidence.tool)) ||
        !evidence.arguments ||
        !runs.readToolEvidence ||
        run.status !== 'running' ||
        !run.input.sessionContext ||
        principal?.subject.kind !== 'user' ||
        principal.tenantId !== run.tenantId ||
        principal.workspaceId !== run.workspaceId ||
        !isDeepStrictEqual(principal, run.binding?.principal)
      )
        throw new Error('office_run_evidence_context_required');
      // Current ledger receipts contain the tool output itself. The historical
      // Session adapter adds an outcome envelope; do not parse current content
      // as that envelope or return the adapted serialization to the caller.
      let result: unknown;
      try {
        result = JSON.parse(evidence.result.content);
      } catch {
        throw new Error('office_run_evidence_unsupported');
      }
      const source = {
        runId: run.id,
        callId: evidence.callId,
        tool: evidence.tool,
        arguments: evidence.arguments.content,
        content: JSON.stringify({ outcome: 'succeeded', result })
      };
      const checkRun = async () => {
        signal?.throwIfAborted();
        const current = await runs.getRun(run.id);
        if (!current || !isDeepStrictEqual(authority(current), expectedAuthority))
          throw new Error('office_run_evidence_context_changed');
        if (!(await runs.revalidateSessionRun?.(run.id))?.ok)
          throw new Error('session_authorization_revoked');
        signal?.throwIfAborted();
      };
      const checkSource = async () => {
        signal?.throwIfAborted();
        const [allowed] = await authorizeSource(run, [source]);
        signal?.throwIfAborted();
        if (allowed !== true)
          throw new Error(
            allowed === 'unsupported'
              ? 'office_run_evidence_unsupported'
              : 'office_run_evidence_source_denied'
          );
      };
      await checkRun();
      await checkSource();
      // A receipt can be erased or replaced while the domain owner is reading.
      // Re-read the canonical ID, never resolve a possibly reused alias again.
      const current = await runs.readToolEvidence(run.id, evidence.callId);
      if (!current || !isDeepStrictEqual(current, evidence))
        throw new Error('office_run_evidence_changed_or_unavailable');
      await checkSource();
      await checkRun();
    }
  };
}
