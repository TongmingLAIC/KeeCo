import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import { withCapabilityApprovalPolicy } from './capability-approval-policy.js';
import type { CapabilityPermissions } from './capability-permissions-core.js';
import { sessionOwnershipPolicy, type OfficeUseScopes } from './session-tool-waivers.js';

export {
  createSessionApprovalPolicy,
  sessionOwnershipPolicy,
  type OfficeUseScopes,
  type SessionApprovalPolicyOptions
} from './session-tool-waivers.js';

/** Session ownership decides first; the host's capability authority, when it has one, decides the rest. */
export function createSessionToolApprovalPolicy(options: {
  runs: Pick<RunStore, 'getRun'>;
  officeUse: OfficeUseScopes;
  sessionOwnedTools?: () => readonly string[];
  permissions?: CapabilityPermissions;
}): ToolApprovalPolicy {
  const ownership = sessionOwnershipPolicy(options);
  return options.permissions
    ? withCapabilityApprovalPolicy(ownership, options.runs, options.permissions)
    : ownership;
}

export { withCapabilityApprovalPolicy } from './capability-approval-policy.js';
