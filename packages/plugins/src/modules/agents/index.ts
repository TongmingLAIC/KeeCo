import { postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { AgentAuthoringService, SqlAgentPlatformStore } from '@keeco/agent-platform';
import {
  createAuthoringActorGate,
  type AuthoringIdentityPort
} from '../../libraries/authoring/gate.js';
import {
  createCreatorNativeTools,
  type CreatorMcpOptions
} from '../../libraries/authoring/creator.js';
import {
  createOptimizationNativeTools,
  type OptimizationHost
} from '../../libraries/authoring/optimization.js';
import type { BuiltinToolContribution } from '../types.js';
import { agentAuthoringTools, type AgentCreationProvenanceReader } from './tools.js';

/**
 * Agents: the five `agent-authoring.*` draft operations plus the
 * `agent_creator_*` and `agent_optimize_*` surfaces bound to this module's
 * registry commands. Module construction owns the store and service; the host
 * supplies the database pool, the permission port, and the creator/optimizer
 * registries.
 */

export * from './tools.js';
export * from './providers.js';

/** Registry commands whose creator drafts this module owns. */
export const AGENT_CREATOR_COMMANDS = ['agent-creator'] as const;
/** Registry strategies whose optimization jobs this module owns. */
export const AGENT_OPTIMIZE_COMMANDS = ['agent-optimize'] as const;

export function createAgentAuthoringTools(options: {
  pool: Pool;
  permissions: AuthoringIdentityPort;
  creation?: AgentCreationProvenanceReader;
  authorizeDerivation?: NonNullable<ConstructorParameters<typeof AgentAuthoringService>[2]>;
}): BuiltinToolContribution[] {
  const store = new SqlAgentPlatformStore(postgresEngine(options.pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const agents = new AgentAuthoringService(store, undefined, options.authorizeDerivation);
  const actor = createAuthoringActorGate(options.pool, options.permissions);
  return agentAuthoringTools({
    agents,
    actor,
    ...(options.creation ? { creation: options.creation } : {})
  });
}

export function agentCreatorTools(options: CreatorMcpOptions): BuiltinToolContribution[] {
  return createCreatorNativeTools(options, AGENT_CREATOR_COMMANDS);
}

export function agentOptimizerTools(host: OptimizationHost): BuiltinToolContribution[] {
  return createOptimizationNativeTools(host, AGENT_OPTIMIZE_COMMANDS);
}

export * from '@keeco/agent-platform';
