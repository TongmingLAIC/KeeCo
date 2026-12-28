import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';

/** Copy credentials without minting, rotating, decrypting or disclosing tokens.
 * Both v2 encodings are explicitly distinguished by hash_scheme. Source data
 * stays intact; a repeated import never undoes revocation or hash upgrades.
 */
export async function importLegacyGatewayKeys(
  pool: Pool,
  options: {
    sourceSchema: string;
    apply?: boolean;
    legacyPepper: Uint8Array;
  }
) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(options.sourceSchema)) throw new Error('源 schema 无效。');
  if (options.legacyPepper.length < 32) throw new Error('需要原始网关 pepper。');
  const client = await pool.connect();
  const report = {
    apply: options.apply ?? false,
    scanned: 0,
    imported: 0,
    alreadyMapped: 0,
    active: 0,
    revoked: 0,
    application: 0,
    coding: 0,
    legacyHmac: 0,
    legacySha: 0
  };
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const current = (await client.query('SELECT current_schema() AS name')).rows[0].name;
    if (current === options.sourceSchema) throw new Error('源与目标不能相同。');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext(current_schema()),hashtext('production-key-import'))"
    );
    const rows = (
      await client.query(`SELECT * FROM "${options.sourceSchema}".gateway_api_keys ORDER BY id`)
    ).rows;
    const users = new Map(
      (
        await client.query(
          'SELECT m.legacy_user_id,u.id,u.tenant_id FROM identity_migration_map m JOIN identity_users u ON u.id=m.identity_user_id'
        )
      ).rows.map((r) => [r.legacy_user_id, r])
    );
    const tenants = new Map(
      (
        await client.query(
          'SELECT legacy_tenant_id,identity_tenant_id FROM identity_tenant_migration_map WHERE source_schema=$1',
          [options.sourceSchema]
        )
      ).rows.map((r) => [r.legacy_tenant_id, r.identity_tenant_id])
    );
    for (const row of rows) {
      report.scanned++;
      if (
        (
          await client.query(
            'SELECT 1 FROM gateway_key_migration_map WHERE source_schema=$1 AND legacy_key_id=$2',
            [options.sourceSchema, row.id]
          )
        ).rowCount
      ) {
        report.alreadyMapped++;
        continue;
      }
      const user = users.get(row.user_id);
      const tenantId = tenants.get(row.tenant_id);
      if (!user || !tenantId || user.tenant_id !== tenantId)
        throw new Error('密钥所有者未映射或不匹配。');
      if (row.service_account_id) throw new Error('导入其密钥前需要先迁移服务账号。');
      if (
        !['general', 'coding_agent'].includes(row.purpose) ||
        !['active', 'revoked'].includes(row.status)
      )
        throw new Error('不支持的旧式密钥状态。');
      const scheme = /^[0-9a-f]{64}$/.test(row.token_hash)
        ? 'legacy-sha256-hex'
        : /^v2:[A-Za-z0-9+/]{43}$/.test(row.token_hash)
          ? 'legacy-hmac-sha256-b64'
          : null;
      if (!scheme) throw new Error('不支持的旧式令牌哈希。');
      // Legacy [] / null means unrestricted. KeeCo uses omitted dimensions;
      // its explicit [] means deny-all, so direct JSON copying is incorrect.
      if (row.scopes !== null && !(Array.isArray(row.scopes) && row.scopes.length === 0))
        throw new Error('旧式自定义范围需要显式映射。');
      if (row.workspace_scope?.length || row.ip_allowlist?.length)
        throw new Error('旧式工作区/IP 范围需要先落实强制执行再迁移。');
      const scopes: Record<string, string[]> = {};
      if (row.endpoint_scope?.length) scopes.endpoints = row.endpoint_scope;
      if (row.model_scope?.length) scopes.models = row.model_scope;
      const id = newEntityId();
      await client.query(
        `INSERT INTO gateway_api_keys
        (id,tenant_id,user_id,name,token_preview,token_hash,hash_scheme,scopes,status,expires_at,last_used_at,revoked_at,deleted,created_at,updated_at,purpose,app_kind,rotation_due_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [
          id,
          tenantId,
          user.id,
          row.name,
          row.token_preview,
          row.token_hash,
          scheme,
          JSON.stringify(scopes),
          row.status,
          row.expires_at,
          row.last_used_at,
          row.revoked_at,
          row.deleted,
          row.created_at,
          row.updated_at,
          row.purpose,
          row.app_kind,
          row.rotation_due_at
        ]
      );
      await client.query('INSERT INTO gateway_key_migration_map VALUES ($1,$2,$3)', [
        options.sourceSchema,
        row.id,
        id
      ]);
      report.imported++;
      if (row.status === 'active') report.active++;
      else report.revoked++;
      if (row.purpose === 'general') report.application++;
      else report.coding++;
      if (scheme === 'legacy-hmac-sha256-b64') report.legacyHmac++;
      else report.legacySha++;
    }
    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
