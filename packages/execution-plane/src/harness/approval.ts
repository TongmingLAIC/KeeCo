import type { permissionControl } from '@keeco/plugins/permission-control';
import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import { CapabilityPermissions, capabilityDefinition } from '../capability-permissions.js';

export type { RunToolApprovalPolicy } from './approval-core.js';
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
  policy?: typeof permissionControl
) {
  return createRunToolApprovalPolicyCore(store, waivers, permissions, capabilityDefinition, policy);
}
