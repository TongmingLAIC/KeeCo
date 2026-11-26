import type { Pool, PoolClient } from 'pg';
import { pluginOwnerKey, type PluginOwner } from '@keeco/contracts';
import type { StandardState } from './standard-types.js';
import { StandardPluginError, emptyStandardState } from './standard-types.js';

const standardTables = [
  ['plugin_standard_revisions', 'revisions'],
  ['plugin_standard_imports', 'imports'],
  ['plugin_standard_controls', 'controls'],
  ['plugin_standard_audits', 'audits']
] as const;

const packageRowsSql = `SELECT jsonb_build_object('id',id,'tenantId',tenant_id,'sourceNamespace',source_namespace,'packageKey',package_key,'version',version,'digest',digest,'kind',kind,'trust',trust,'manifest',manifest,'dependencies',dependencies,'status',status,'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS record FROM plugin_packages WHERE tenant_id=$1 AND source_namespace IN ('agent-plugins','bundle','keeco-manifest')`;

const installationRowsSql = `SELECT jsonb_build_object('id',i.id,'tenantId',i.tenant_id,'packageId',i.package_id,'scopeKind',i.scope_kind,'scopeId',i.scope_id,'desiredState',i.desired_state,'observedState',i.observed_state,'controlVersion',i.control_version,'idempotencyKey',i.idempotency_key,'activatedAt',i.activated_at,'revokedAt',i.revoked_at,'revokeReason',i.revoke_reason,'lastError',i.last_error,'createdAt',i.created_at,'updatedAt',i.updated_at) AS record FROM plugin_installations i JOIN plugin_packages p ON p.id=i.package_id WHERE i.tenant_id=$1 AND p.tenant_id=$1 AND p.source_namespace IN ('agent-plugins','bundle','keeco-manifest')`;

/** Load one tenant partition. JSON snapshots avoid timestamp coercion and keep source versions losslessly separate. */
async function loadStandardState(
  client: PoolClient,
  tenantId: string,
  owner: PluginOwner
): Promise<StandardState> {
  const state = emptyStandardState();
  for (const [table, field] of standardTables) {
    const result = await client.query<{ record: unknown }>(
      `SELECT record FROM ${table} WHERE tenant_id=$1 ORDER BY id`,
      [tenantId]
    );
    Object.assign(state, { [field]: result.rows.map((row) => row.record) });
  }
  const base = await client.query<{ record: StandardState['packages'][number] }>(packageRowsSql, [
    tenantId
  ]);
  const packageOwner = (packageId: string) => {
    const revision = state.revisions.find((row) => row.packageId === packageId);
    if (!revision || pluginOwnerKey(revision.owner) !== pluginOwnerKey(owner))
      throw new StandardPluginError('conflict', 'Plugin owner partition changed');
    return structuredClone(revision.owner);
  };
  state.packages = base.rows.map((row) => ({
    ...row.record,
    owner: packageOwner(row.record.id)
  }));
  const installs = await client.query<{ record: StandardState['installations'][number] }>(
    installationRowsSql,
    [tenantId]
  );
  state.installations = installs.rows.map((row) => ({
    ...row.record,
    owner: packageOwner(row.record.packageId)
  }));
  return state;
}

/** Companion rows share the base platform transaction and configured search_path. */
export async function standardPgTransaction<T>(
  pool: Pool,
  tenantId: string,
  owner: PluginOwner,
  mutate: (state: StandardState) => T
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO plugin_standard_tenants (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [tenantId]
    );
    await client.query(
      'SELECT tenant_id FROM plugin_standard_tenants WHERE tenant_id=$1 FOR UPDATE',
      [tenantId]
    );
    const state = await loadStandardState(client, tenantId, owner);
    const before = structuredClone(state);
    const output = mutate(state);
    for (const records of Object.values(state))
      if (records.some((record: { tenantId: string }) => record.tenantId !== tenantId))
        throw new StandardPluginError('conflict', 'Cross-partition standard state');
    for (const field of ['packages', 'installations', 'revisions'] as const)
      if (
        state[field].some(
          (record) => !record.owner || pluginOwnerKey(record.owner) !== pluginOwnerKey(owner)
        )
      )
        throw new StandardPluginError('conflict', 'Cross-owner plugin record');
    for (const pkg of state.packages) {
      if (before.packages.some((row) => row.id === pkg.id)) continue;
      await client.query(
        `INSERT INTO plugin_packages (id,tenant_id,source_namespace,package_key,version,digest,kind,trust,manifest,dependencies,status,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          pkg.id,
          tenantId,
          pkg.sourceNamespace,
          pkg.packageKey,
          pkg.version,
          pkg.digest,
          pkg.kind,
          pkg.trust,
          JSON.stringify(pkg.manifest),
          JSON.stringify(pkg.dependencies),
          pkg.status,
          pkg.createdAt
        ]
      );
    }
    for (const row of state.installations) {
      const old = before.installations.find((value) => value.id === row.id);
      if (old && JSON.stringify(old) === JSON.stringify(row)) continue;
      if (!old)
        await client.query(
          `INSERT INTO plugin_installations (id,tenant_id,package_id,scope_kind,scope_id,desired_state,observed_state,control_version,idempotency_key,activated_at,revoked_at,revoke_reason,last_error,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            row.id,
            tenantId,
            row.packageId,
            row.scopeKind,
            row.scopeId,
            row.desiredState,
            row.observedState,
            row.controlVersion,
            row.idempotencyKey,
            row.activatedAt,
            row.revokedAt,
            row.revokeReason,
            row.lastError,
            row.createdAt,
            row.updatedAt
          ]
        );
      else {
        const changed = await client.query(
          `UPDATE plugin_installations SET package_id=$3,desired_state=$4,observed_state=$5,control_version=$6,activated_at=$7,revoked_at=$8,revoke_reason=$9,last_error=$10,updated_at=$11 WHERE id=$1 AND tenant_id=$2 AND control_version=$12`,
          [
            row.id,
            tenantId,
            row.packageId,
            row.desiredState,
            row.observedState,
            row.controlVersion,
            row.activatedAt,
            row.revokedAt,
            row.revokeReason,
            row.lastError,
            row.updatedAt,
            old.controlVersion
          ]
        );
        if (changed.rowCount !== 1)
          throw new StandardPluginError(
            'cas_conflict',
            'Installation changed outside this transaction'
          );
      }
    }
    for (const [table, field] of [
      ['plugin_standard_revisions', 'revisions'],
      ['plugin_standard_imports', 'imports'],
      ['plugin_standard_controls', 'controls'],
      ['plugin_standard_audits', 'audits']
    ] as const) {
      for (const row of state[field]) {
        const id = 'id' in row ? row.id : 'packageId' in row ? row.packageId : row.installationId;
        const old = before[field].find(
          (value) =>
            ('id' in value
              ? value.id
              : 'packageId' in value
                ? value.packageId
                : value.installationId) === id
        );
        if (old && JSON.stringify(old) === JSON.stringify(row)) continue;
        const written = await client.query(
          `INSERT INTO ${table} (id,tenant_id,record) VALUES ($1,$2,$3) ON CONFLICT (id) DO UPDATE SET record=EXCLUDED.record WHERE ${table}.tenant_id=EXCLUDED.tenant_id`,
          [id, tenantId, JSON.stringify(row)]
        );
        if (written.rowCount !== 1)
          throw new StandardPluginError('conflict', 'Companion row belongs to another tenant');
      }
    }
    await client.query('COMMIT');
    return structuredClone(output);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Read-only snapshot of the same partition. A repeatable-read transaction keeps every
 * table on one committed revision and never writes the owner document. */
export async function standardPgRead<T>(
  pool: Pool,
  tenantId: string,
  owner: PluginOwner,
  read: (state: StandardState) => T
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const state = await loadStandardState(client, tenantId, owner);
    const output = read(state);
    await client.query('COMMIT');
    return structuredClone(output);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
