import type { ToolApprovalPolicy } from '@keeco/agent-runtime';
import { withCapabilityApprovalPolicy } from './capability-approval-policy.js';
import type { CapabilityPermissions } from './capability-permissions-core.js';
import { sessionOwnershipPolicy } from './session-tool-waivers.js';

export {
  createSessionApprovalPolicy,
  sessionOwnershipPolicy,
  type SessionApprovalPolicyOptions
} from './session-tool-waivers.js';

/** Session ownership decides first; the host's capability authority, when it has one, decides the rest. */
export function createSessionToolApprovalPolicy(
  options: Parameters<typeof sessionOwnershipPolicy>[0] & {
    permissions?: CapabilityPermissions;
  }
): ToolApprovalPolicy {
  const ownership = sessionOwnershipPolicy(options);
  return options.permissions
    ? withCapabilityApprovalPolicy(ownership, options.runs, options.permissions)
    : ownership;
}

export { withCapabilityApprovalPolicy } from './capability-approval-policy.js';
