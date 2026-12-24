import type { AgentContextContributor } from '@keeco/agent-context';
import {
  ReferenceMaterialChangedError,
  type AgentContextAssemblyRequest
} from '@keeco/agent-runtime/portable';

import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import { startHarnessTiming } from '@keeco/harness/core';
import { parseResourceMemoryMaterials, type ResourceMemoryProvider } from '@keeco/memory/portable';

export interface AgentMemoryContexts {
  getOuterRun(id: string): Promise<{
    tenantId: string;
    workspaceId: string;
    principal: { subjectKind: string; subjectId: string } | null;
    collaborationId: string;
  } | null>;
}
export type AgentMemorySource = ResourceMemoryProvider;

export async function readAgentMemory(
  memory: AgentMemorySource,
  request: Pick<
    AgentContextAssemblyRequest,
    'principal' | 'scope' | 'reference' | 'sessionId' | 'signal'
  > & { runId?: string },
  contexts?: AgentMemoryContexts
): Promise<string | null> {
  request.signal?.throwIfAborted();
  const principal = request.principal;
  if (!principal || principal.subject.kind !== 'user') return null;
  if (
    !request.scope ||
    request.scope.tenantId !== principal.tenantId ||
    request.scope.workspaceId !== principal.workspaceId
  )
    throw new Error('Memory context scope does not match the submitting principal');
  const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
  let sessionId: string | null = null;
  if (request.sessionId) {
    // The owner rechecks current Session membership/history before returning memory.
    sessionId = request.sessionId;
  } else if (request.reference?.kind === 'collaboration') {
    // A context reference identifies an outer run, not a collaboration space.
    const outer = await contexts?.getOuterRun(request.reference.id);
    if (
      !outer ||
      outer.tenantId !== principal.tenantId ||
      outer.workspaceId !== principal.workspaceId ||
      outer.principal?.subjectKind !== principal.subject.kind ||
      outer.principal.subjectId !== principal.subject.id
    )
      throw new Error('Memory context owner mismatch');
    sessionId = outer.collaborationId;
  }
  const endRead = startHarnessTiming('memory.read');
  let materials;
  try {
    materials = await memory.readMaterials({
      ...actor,
      sessionId,
      ...(request.runId ? { runId: request.runId } : {}),
      ...(principal.delegatedBy ? { delegated: true } : {}),
      ...(request.signal ? { signal: request.signal } : {})
    });
  } finally {
    endRead?.();
  }
  request.signal?.throwIfAborted();
  const result = parseResourceMemoryMaterials(materials);
  if (
    !isDeepStrictEqual(result.scope, { kind: 'resource', ...actor, sessionId }) ||
    result.format !== 'keeco.resource-memory.v1' ||
    result.trust !== 'reference'
  )
    throw new Error('Memory material scope mismatch');
  return result.materials.length ? JSON.stringify(result) : null;
}

/** Both API and workers read memory through its owner and persist it in the model call. */
export function agentMemoryContributor(
  memory: AgentMemorySource,
  contexts?: AgentMemoryContexts
): AgentContextContributor {
  return {
    id: 'keeco.core-memory',
    version: '2',
    order: -100,
    contribute: (request) => readAgentMemory(memory, request, contexts),
    async validate(request, content) {
      const current = await readAgentMemory(memory, request, contexts);
      const previous = content ? parseResourceMemoryMaterials(JSON.parse(content)) : null;
      const next = current ? parseResourceMemoryMaterials(JSON.parse(current)) : null;
      if (previous && next && !isDeepStrictEqual(previous.scope, next.scope))
        throw new Error('core_memory_changed_during_assembly');
      // Revision is provenance, not a conversation precondition. Only changed
      // content/visibility needs a refreshed model input; permission checks above
      // always run, even for identical text.
      const contentOnly = (value: typeof previous) =>
        value && {
          ...value,
          materials: value.materials.map((item) => ({
            ...item,
            source: { ...item.source, revision: undefined }
          }))
        };
      if (isDeepStrictEqual(contentOnly(previous), contentOnly(next))) return;
      // Authorization failures above remain fatal. An authorized content update,
      // including adding/removing a memory, simply asks for the current content.
      throw new ReferenceMaterialChangedError(
        'keeco.core-memory',
        'core_memory_changed_during_assembly'
      );
    }
  };
}
