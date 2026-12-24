import { postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { WorkflowAuthoringService, SqlAgentPlatformStore } from '@keeco/agent-platform';
import {
  createAuthoringActorGate,
  type AuthoringIdentityPort
} from '../../libraries/authoring/gate.js';
import type { BuiltinToolContribution } from '../types.js';
import { workflowAuthoringTools } from './tools.js';

/**
 * Workflows: `workflow-authoring.*` draft operations over
 * `@keeco/agent-platform`'s WorkflowAuthoringService. Module construction owns
 * the store and service; the host only supplies the database pool and the
 * permission port.
 */

export * from './tools.js';

export function createWorkflowAuthoringTools(options: {
  pool: Pool;
  permissions: AuthoringIdentityPort;
}): BuiltinToolContribution[] {
  const store = new SqlAgentPlatformStore(postgresEngine(options.pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const workflows = new WorkflowAuthoringService(store);
  const actor = createAuthoringActorGate(options.pool, options.permissions);
  return workflowAuthoringTools({ workflows, actor });
}
