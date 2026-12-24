import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import type { RunRecord, RunStore } from '@keeco/agent-runtime/portable';
import { parseResourceMemoryMaterials } from '@keeco/memory/portable';
import {
  readAgentMemory,
  type AgentMemoryContexts,
  type AgentMemorySource
} from '@keeco/plugins/composition/libraries/memory-source';
import type { RunEvidenceAuthorizer } from './run-evidence.js';

/** Old receipts are evidence, not grants to read a previous audience or revision. */
export function coreMemoryRunEvidenceAuthorizer(
  memory: AgentMemorySource,
  runs: Pick<RunStore, 'getRun' | 'readToolEvidence' | 'revalidateSessionRun'>,
  contexts?: AgentMemoryContexts,
  historical = false
): RunEvidenceAuthorizer {
  const authority = (run: RunRecord) => ({
    id: run.id,
    tenantId: run.tenantId,
    workspaceId: run.workspaceId,
    status: run.status,
    executionKind: run.executionKind,
    leaseGeneration: run.leaseGeneration,
    binding: run.binding,
    principal: run.input.principal,
    session: run.input.sessionContext,
    reference: run.input.context
  });
  return {
    async authorize(run, evidence, signal) {
      signal?.throwIfAborted();
      const expectedAuthority = structuredClone(authority(run));
      const principal = run.input.principal;
      if (
        evidence.tool !== 'memory.read' ||
        !runs.readToolEvidence ||
        run.status !== 'running' ||
        principal?.subject.kind !== 'user' ||
        principal.tenantId !== run.tenantId ||
        principal.workspaceId !== run.workspaceId ||
        !isDeepStrictEqual(principal, run.binding?.principal)
      )
        throw new Error('core_memory_evidence_context_required');

      let recorded: ReturnType<typeof parseResourceMemoryMaterials> | null;
      try {
        let text = evidence.result.content;
        if (evidence.result.encoding === 'stored-json') {
          const envelope: unknown = JSON.parse(text);
          if (
            !envelope ||
            typeof envelope !== 'object' ||
            Array.isArray(envelope) ||
            Object.keys(envelope).length !== 1 ||
            !('text' in envelope) ||
            typeof envelope.text !== 'string'
          )
            throw new Error('invalid memory receipt');
          text = envelope.text;
        }
        recorded = text === '' ? null : parseResourceMemoryMaterials(JSON.parse(text));
      } catch {
        throw new Error('core_memory_evidence_unsupported');
      }
      const checkRun = async () => {
        signal?.throwIfAborted();
        const current = await runs.getRun(run.id);
        if (!current || !isDeepStrictEqual(authority(current), expectedAuthority))
          throw new Error('core_memory_evidence_context_changed');
        if (run.input.sessionContext && !(await runs.revalidateSessionRun?.(run.id))?.ok)
          throw new Error('session_authorization_revoked');
        signal?.throwIfAborted();
      };
      const checkSource = async () => {
        const current = await readAgentMemory(
          memory,
          {
            runId: run.id,
            principal,
            scope: run,
            ...(run.input.sessionContext ? { sessionId: run.input.sessionContext.sessionId } : {}),
            ...(run.input.context ? { reference: run.input.context } : {}),
            ...(signal ? { signal } : {})
          },
          contexts
        );
        if (historical && memory.authorizeHistory) {
          const permitted = await memory.authorizeHistory(
            {
              runId: run.id,
              tenantId: run.tenantId,
              userId: principal.subject.id,
              sessionId: run.input.sessionContext?.sessionId ?? recorded?.scope.sessionId ?? null,
              ...(principal.delegatedBy ? { delegated: true } : {}),
              ...(signal ? { signal } : {})
            },
            recorded
          );
          if (!permitted) throw new Error('core_memory_evidence_source_denied');
          return;
        }
        if (!isDeepStrictEqual(recorded, current === null ? null : JSON.parse(current)))
          throw new Error('core_memory_evidence_source_changed_or_denied');
      };
      await checkRun();
      await checkSource();
      // Resolve aliases once. Recheck the exact ledger entry before returning its bytes.
      const current = await runs.readToolEvidence(run.id, evidence.callId);
      if (!current || !isDeepStrictEqual(current, evidence))
        throw new Error('core_memory_evidence_changed_or_unavailable');
      await checkSource();
      await checkRun();
    }
  };
}
