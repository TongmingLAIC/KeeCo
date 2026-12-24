import { z } from 'zod';
import type { RunRecord } from '@keeco/agent-runtime';
import type { Principal } from '@keeco/contracts';
import {
  agentDerivationSourceSchema,
  type AgentCreationExecutionContext
} from '@keeco/agent-platform';
import type { BuiltinToolContribution } from '../../modules/types.js';
export type AgentCreationProvenanceReader = (input: {
  run: RunRecord;
  arguments: Record<string, unknown>;
  dispatch: NonNullable<Parameters<BuiltinToolContribution['run']>[3]>;
}) => Promise<{ principal: Principal; execution: AgentCreationExecutionContext }>;

/** Exact pre-source contract retained for already bound native dispatches. */
export const agentCreationArgumentsWithoutSourceSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(256),
  spec: z.record(z.string(), z.unknown()).optional()
});
export const agentCreationArgumentsSchema = agentCreationArgumentsWithoutSourceSchema.extend({
  sourceCandidate: agentDerivationSourceSchema.optional()
});
