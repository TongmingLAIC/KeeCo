import type { RunStore } from '@keeco/agent-runtime';
import type { Principal } from '@keeco/contracts';
import { agentCreationExecutionSchema } from '@keeco/agent-platform';
import {
  agentCreationArgumentsSchema,
  agentCreationArgumentsWithoutSourceSchema,
  type AgentCreationProvenanceReader
} from '@keeco/plugins/composition/libraries/authoring/agent-creation';
import { createToolCreationProvenanceReader } from './tool-creation-provenance.js';

/** Uses the same ledger reader as Creator admission; no independent execution authority. */
export function createAgentCreationProvenanceReader(options: {
  store: RunStore;
  principalOf(runId: string): Promise<Principal | null>;
}): AgentCreationProvenanceReader {
  const read = createToolCreationProvenanceReader({
    ...options,
    schema: agentCreationArgumentsSchema,
    compatibleSchemas: [agentCreationArgumentsWithoutSourceSchema],
    capabilityId: 'agent-authoring.create',
    errorCode: 'agent_creation_execution_unverifiable'
  });
  return async (input) => {
    const captured = await read(input);
    return {
      principal: captured.principal,
      execution: {
        evidence: Object.freeze(agentCreationExecutionSchema.parse(captured.execution.evidence)),
        assertCurrent: captured.execution.assertCurrent
      }
    };
  };
}
