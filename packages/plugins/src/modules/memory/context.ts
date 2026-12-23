import type { AgentContextContributor } from '@keeco/agent-context';
import { ReferenceMaterialChangedError } from '@keeco/agent-runtime/portable';

import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import { parseResourceMemoryMaterials } from '@keeco/memory/portable';

import {
  readAgentMemory,
  type AgentMemoryContexts,
  type AgentMemorySource
} from '../../libraries/memory-source.js';
export { readAgentMemory, type AgentMemoryContexts, type AgentMemorySource };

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
