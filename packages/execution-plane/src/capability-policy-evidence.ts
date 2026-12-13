import type { Pool } from 'pg';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { authorizationBasisRefSchema, type AuthorizationBasisRef } from '@keeco/contracts';
import { postgresTransactionEngine } from '@keeco/storage';
import {
  AccountParticipationService,
  IdentityAuthorizationService,
  SqlIdentityStore,
  SqlRoleDirectoryStore,
  authorizationSnapshotDigest,
  identityGovernanceAuthoritySchema,
  type IdentityAuthentication
} from '@keeco/identity';
import { permissionDigest, type CapabilityPermissions } from './capability-permissions-core.js';

const label = z.string().min(1).max(256);
const policyCommand = z.strictObject({
  tenantId: label,
  capability: label,
  allowUse: z.boolean(),
  allowDelegation: z.boolean(),
  allowPersistent: z.boolean(),
  requireConfirmation: z.boolean().optional(),
  revision: z.number().int().nonnegative()
});
export type EnterpriseCapabilityPolicyCommand = z.infer<typeof policyCommand>;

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

function failure(code: string, statusCode: number): never {
  throw Object.assign(new Error(code), { statusCode });
}
function reference(
  id: string,
  snapshot: EnterpriseCapabilityPolicySnapshot
): AuthorizationBasisRef {
  return authorizationBasisRefSchema.parse({
    authority: 'account',
    domain: 'capability',
    id,
    scope: { tenantId: snapshot.tenantId, userId: snapshot.governance.memberId },
    revision: String(snapshot.revision),
    contentDigest: authorizationSnapshotDigest(snapshot)
  });
}

/** Writes the existing enterprise policy and its original event atomically.
 * Node composition only: the personal-local owner has no enterprise policy store. */
export async function setEnterpriseCapabilityPolicy(
  permissions: CapabilityPermissions,
  source: IdentityAuthentication,
  input: EnterpriseCapabilityPolicyCommand
): Promise<{ revision: number; basis: AuthorizationBasisRef }> {
  source = structuredClone(source);
  const parsed = policyCommand.safeParse(structuredClone(input));
  if (!parsed.success) failure('invalid_policy', 400);
  const command = parsed.data;
  const identity = await permissions.identity(source);
  const actor = identity.contexts.find(
    (c) => c.tenantId === command.tenantId && c.kind !== 'personal'
  );
  if (!actor) failure('policy_management_forbidden', 403);
  const definition = permissions.definitionsFor([actor]).find((d) => d.id === command.capability);
  if (!definition || (definition.tenantId && definition.tenantId !== command.tenantId))
    failure('invalid_policy', 400);
  if (
    (command.allowUse || command.allowDelegation || command.allowPersistent) &&
    !definition.registered
  )
    failure('capability_unavailable', 409);
  // Existing catalogue digests include optional properties; use its own projection.
  const definitionDigest = permissionDigest(definition);
  const client = await permissions.pool.connect();
  const poolView = client as unknown as Pool;
  const participation = new AccountParticipationService(poolView);
  const directory = new SqlRoleDirectoryStore(postgresTransactionEngine(client));
  const authorization = new IdentityAuthorizationService({
    users: new SqlIdentityStore(postgresTransactionEngine(client)),
    directory,
    transactor: null,
    audit: null
  });
  try {
    await client.query('BEGIN');
    await permissions.participation.lockAuthorizationContexts(source, [actor.id], client);
    const inspect = async () => {
      const current = await participation.list(source);
      if (
        current.accountId !== identity.subjectId ||
        !current.contexts.some(
          (c) =>
            c.id === actor.id &&
            c.tenantId === command.tenantId &&
            c.kind !== 'personal' &&
            c.state === 'active' &&
            !c.requiresEnterpriseAuthentication
        )
      )
        failure('policy_management_forbidden', 403);
      const decision = await authorization.authorize({
        subjectId: actor.id,
        scope: { kind: 'tenant', tenantId: command.tenantId },
        permission: 'capability.policy.manage'
      });
      if (!decision.allowed) failure('policy_management_forbidden', 403);
      const permission = await directory.getPermissionByCode('capability.policy.manage');
      const access = await directory.effectiveAccess(command.tenantId, actor.id);
      if (!permission || !access.permissions.includes(permission.code))
        failure('policy_management_forbidden', 403);
      if (
        permissionDigest(
          permissions.definitionsFor([actor]).find((d) => d.id === command.capability)
        ) !== definitionDigest
      )
        failure('capability_definition_changed', 409);
      const authority = await directory.governanceAuthority(command.tenantId, actor.id);
      const bindings = authority.bindings;
      const roleBasis = [
        ...new Map(
          bindings.flatMap((binding) => binding.basis).map((ref) => [ref.id, ref])
        ).values()
      ].sort((a, b) => a.id.localeCompare(b.id));
      return governanceSchema.parse({
        accountId: current.accountId,
        memberId: actor.id,
        permission: permission.code,
        permissionId: permission.id,
        roles: [...access.roles].sort(),
        roleBasis,
        rolePermissions: authority.roles,
        roleBasisStatus:
          bindings.length > 0 && bindings.every((binding) => binding.status === 'recorded')
            ? 'recorded'
            : 'incomplete'
      });
    };
    const governance = await inspect();
    const current = (
      await client.query(
        'SELECT revision,require_confirmation FROM capability_enterprise_policies WHERE tenant_id=$1 AND capability=$2 FOR UPDATE',
        [command.tenantId, command.capability]
      )
    ).rows[0];
    if ((current?.revision ?? 0) !== command.revision) failure('policy_conflict', 409);
    const snapshot = policySnapshot.parse({
      ...command,
      schemaVersion: 1,
      revision: command.revision + 1,
      requireConfirmation: command.requireConfirmation ?? current?.require_confirmation ?? false,
      governance
    });
    const values = [
      snapshot.tenantId,
      snapshot.capability,
      snapshot.allowUse,
      snapshot.allowDelegation,
      snapshot.allowPersistent,
      snapshot.requireConfirmation,
      actor.id,
      snapshot.revision
    ];
    const result = current
      ? await client.query(
          `UPDATE capability_enterprise_policies SET allow_use=$3,allow_delegation=$4,
          allow_persistent=$5,require_confirmation=$6,updated_by=$7,revision=$8,updated_at=now()
          WHERE tenant_id=$1 AND capability=$2 AND revision=$8-1 RETURNING revision`,
          values
        )
      : await client.query(
          `INSERT INTO capability_enterprise_policies
          (tenant_id,capability,allow_use,allow_delegation,allow_persistent,require_confirmation,updated_by,revision)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,capability) DO NOTHING RETURNING revision`,
          values
        );
    if (result.rowCount !== 1) failure('policy_conflict', 409);
    const eventId = newEntityId();
    await client.query(
      'INSERT INTO capability_enterprise_policy_events(id,tenant_id,capability,policy,revision,updated_by) VALUES($1,$2,$3,$4,$5,$6)',
      [eventId, snapshot.tenantId, snapshot.capability, snapshot, snapshot.revision, actor.id]
    );
    if (authorizationSnapshotDigest(await inspect()) !== authorizationSnapshotDigest(governance))
      failure('policy_authority_changed', 409);
    // Also verify the persisted state: triggers or same-transaction governance
    // changes cannot leave an event describing a different committed policy.
    const persisted = (
      await client.query(
        `SELECT revision,allow_use,allow_delegation,allow_persistent,require_confirmation,updated_by
      FROM capability_enterprise_policies WHERE tenant_id=$1 AND capability=$2`,
        [snapshot.tenantId, snapshot.capability]
      )
    ).rows[0];
    if (
      !persisted ||
      persisted.revision !== snapshot.revision ||
      persisted.updated_by !== actor.id ||
      persisted.allow_use !== snapshot.allowUse ||
      persisted.allow_delegation !== snapshot.allowDelegation ||
      persisted.allow_persistent !== snapshot.allowPersistent ||
      persisted.require_confirmation !== snapshot.requireConfirmation
    )
      failure('policy_conflict', 409);
    const basis = reference(eventId, snapshot);
    if (!(await readEnterpriseCapabilityPolicyEvidence(client, basis)))
      failure('policy_evidence_mismatch', 409);
    await client.query('COMMIT');
    return { revision: snapshot.revision, basis };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    authorization.close();
    await authorization.drain();
    client.release();
  }
}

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

/** Resolve the policy's actual current revision through its original event.
 * When called with a transaction client, these locks last through the grant. */
export async function currentEnterpriseCapabilityPolicyBasis(
  pool: Pick<Pool, 'query'>,
  tenantId: string,
  capability: string
): Promise<AuthorizationBasisRef | null> {
  const result = await pool.query(
    `SELECT p.*,e.id AS event_id,e.policy,e.updated_by AS event_actor
    FROM capability_enterprise_policies p JOIN capability_enterprise_policy_events e
      ON e.tenant_id=p.tenant_id AND e.capability=p.capability AND e.revision=p.revision
    WHERE p.tenant_id=$1 AND p.capability=$2 FOR SHARE OF p,e`,
    [tenantId, capability]
  );
  if (result.rows.length !== 1) return null;
  const row = result.rows[0];
  const parsed = policySnapshot.safeParse(row.policy);
  if (!parsed.success) return null;
  const snapshot = parsed.data;
  if (
    snapshot.tenantId !== tenantId ||
    snapshot.capability !== capability ||
    snapshot.revision !== row.revision ||
    snapshot.governance.memberId !== row.updated_by ||
    row.event_actor !== row.updated_by ||
    snapshot.allowUse !== row.allow_use ||
    snapshot.allowDelegation !== row.allow_delegation ||
    snapshot.allowPersistent !== row.allow_persistent ||
    snapshot.requireConfirmation !== row.require_confirmation
  )
    return null;
  return reference(row.event_id, snapshot);
}
