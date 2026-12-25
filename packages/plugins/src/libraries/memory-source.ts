import type { AgentContextAssemblyRequest } from '@keeco/agent-runtime/portable';
import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import { startHarnessTiming } from '@keeco/harness/core';
import {
  parseResourceMemoryMaterials,
  type ResourceMemoryProvider,
  type MemoryCommands
} from '@keeco/memory/portable';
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
  contexts?: AgentMemoryContexts,
  observe?: Parameters<AgentMemorySource['readMaterials']>[1]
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
  const resource = {
    ...actor,
    sessionId,
    ...(request.runId ? { runId: request.runId } : {}),
    ...(principal.delegatedBy ? { delegated: true } : {}),
    ...(request.signal ? { signal: request.signal } : {})
  };
  const endRead = startHarnessTiming('memory.read');
  let materials;
  try {
    materials = observe
      ? await memory.readMaterials(resource, observe)
      : await memory.readMaterials(resource);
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

export interface MemoryToolsHost {
  memory?: () => AgentMemorySource | null;
  memoryContexts?: AgentMemoryContexts;
  memoryCommands?: () => MemoryCommands | null;
}
