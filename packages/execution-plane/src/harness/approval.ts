import type { permissionControl } from '@keeco/plugins/permission-control';
import type { SystemCapabilitySource } from '../system-capability-catalog.js';
import type { Pool } from 'pg';
import { PgRunStore } from '@keeco/agent-runtime';
import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import { pgSessionOwnershipPolicy } from '../session-approval-policy.js';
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
        | 'officeTaskAllows'
        | 'matchesTaskGrant'
      >
    >,
  policy?: typeof permissionControl
) {
  return createRunToolApprovalPolicyCore(store, waivers, permissions, capabilityDefinition, policy);
}

export function createPgRunToolApprovalPolicy(
  pool: Pool,
  sessionOwnedTools?: () => readonly string[],
  catalog?: SystemCapabilitySource,
  policy?: typeof permissionControl
): import('./approval-core.js').RunToolApprovalPolicy {
  return createRunToolApprovalPolicy(
    new PgRunStore(pool),
    pgSessionOwnershipPolicy(pool, sessionOwnedTools),
    new CapabilityPermissions(pool, catalog),
    policy
  );
}
