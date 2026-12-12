import { callDecisionFrom, createRunToolApprovalPolicy } from '@keeco/execution-plane';
import type { CallDecisionPolicy, RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import { permissionControl } from '@keeco/plugins/permission-control';

// The permission plugin's decision service, for tests that exercise host approval code.
// Hosts pass it explicitly; the host libraries own no decision of their own.
export { permissionControl };

/** A run loop's approval source: the plugin deciding over the host facts `waivers` supplies. */
export function runApproval(
  store: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  waivers: ToolApprovalPolicy = { waiver: async () => null }
): CallDecisionPolicy {
  return callDecisionFrom(
    createRunToolApprovalPolicy(store, waivers, undefined, permissionControl)
  );
}
