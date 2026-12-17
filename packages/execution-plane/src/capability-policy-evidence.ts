import type { Pool } from 'pg';
import { z } from 'zod';
import { authorizationBasisRefSchema, type AuthorizationBasisRef } from '@keeco/contracts';
import { authorizationSnapshotDigest, identityGovernanceAuthoritySchema } from '@keeco/identity';

const label = z.string().min(1).max(256);
/** An observation of the original directory, not a reusable permission grant. */
const governanceSchema = z.strictObject({
  accountId: label,
  memberId: label,
  permission: z.literal('capability.policy.manage'),
  permissionId: label,
  roles: z.array(label),
  // These are exact binding receipts, not proof that all issuing roots are complete.
  roleBasis: z.array(authorizationBasisRefSchema).optional(),
  roleBasisStatus: z.enum(['recorded', 'incomplete']).optional(),
  rolePermissions: identityGovernanceAuthoritySchema.shape.roles.optional()
});
const policySnapshot = z.strictObject({
  schemaVersion: z.literal(1),
  tenantId: label,
  capability: label,
  revision: z.number().int().positive(),
  allowUse: z.boolean(),
  allowDelegation: z.boolean(),
  allowPersistent: z.boolean(),
  requireConfirmation: z.boolean(),
  governance: governanceSchema
});
export type EnterpriseCapabilityPolicySnapshot = z.infer<typeof policySnapshot>;

/** Internal evidence resolution; callers authorize access via the original port.
 * This reads history only. Its existence never establishes current permission. */
export async function readEnterpriseCapabilityPolicyEvidence(
  pool: Pick<Pool, 'query'>,
  ref: AuthorizationBasisRef
): Promise<EnterpriseCapabilityPolicySnapshot | null> {
  ref = authorizationBasisRefSchema.parse(structuredClone(ref));
  if (ref.authority !== 'account' || ref.domain !== 'capability') return null;
  const row = (
    await pool.query(
      `SELECT id,tenant_id,capability,revision,updated_by,policy
    FROM capability_enterprise_policy_events WHERE id=$1 AND tenant_id=$2 AND updated_by=$3`,
      [ref.id, ref.scope.tenantId, ref.scope.userId]
    )
  ).rows[0];
  if (!row) return null;
  const parsed = policySnapshot.safeParse(row.policy);
  // Historical partial events remain readable elsewhere, without fabricated facts.
  if (!parsed.success) return null;
  const snapshot = parsed.data;
  if (
    snapshot.tenantId !== row.tenant_id ||
    snapshot.capability !== row.capability ||
    snapshot.revision !== row.revision ||
    snapshot.governance.memberId !== row.updated_by ||
    ref.revision !== String(snapshot.revision) ||
    ref.contentDigest !== authorizationSnapshotDigest(snapshot)
  )
    return null;
  return snapshot;
}
