import type { ToolDecisionPolicy } from '@keeco/harness/runtime/tools';
import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import { CapabilityPermissions, capabilityDefinition } from '../capability-permissions.js';

export type { RunToolApprovalPolicy } from './approval-core.js';
export { callDecisionFrom } from './approval-core.js';
import { createRunToolApprovalPolicyCore } from './approval-core.js';

export function createRunToolApprovalPolicy(
  store: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  waivers: ToolApprovalPolicy,
  permissions?: Pick<CapabilityPermissions, 'offer' | 'allows'> &
    Partial<
      Pick<
        CapabilityPermissions,
        | 'definition'
        | 'refreshAvailability'
        | 'recordToolDecision'
        | 'recordDelegation'
        | 'denialReason'
        | 'taskCoversOperation'
      >
    >,
  policy?: ToolDecisionPolicy
) {
  return createRunToolApprovalPolicyCore(store, waivers, permissions, capabilityDefinition, policy);
}
