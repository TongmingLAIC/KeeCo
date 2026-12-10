import type { ContextModelCapacity } from '@keeco/agent-protocol';
import type { ModelCatalogStore } from './catalog/port.js';
import { contextModelCapacityOf } from './context-budget.js';
import {
  resolveAuthorizedModelById,
  type ModelAccessPolicy,
  type ModelPrincipal
} from './resolver.js';

export interface AssemblyModelCapacityDeps {
  readonly store: ModelCatalogStore;
  readonly policy: ModelAccessPolicy;
}

/**
 * Composition helper for the assembly-time capacity port (four-module
 * separation D-1/C-1): resolve the run's sealed catalog identity to a full
 * binding and derive neutral capacity facts for the context assembly
 * request. Fresh resolution per call — a catalog or route change surfaces on
 * the next assembly instead of a stale memo, and the dispatch-time budget
 * check remains the authority that can refuse the call.
 */
export function createAssemblyModelCapacity(
  deps: AssemblyModelCapacityDeps
): (input: {
  modelCatalogId: string | null;
  principal: ModelPrincipal | null;
}) => Promise<ContextModelCapacity | null> {
  return async ({ modelCatalogId, principal }) => {
    if (!principal || !modelCatalogId) return null;
    const binding = await resolveAuthorizedModelById(
      deps.store,
      deps.policy,
      principal,
      modelCatalogId
    );
    return contextModelCapacityOf(binding);
  };
}
