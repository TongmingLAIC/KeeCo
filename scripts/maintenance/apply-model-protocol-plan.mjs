import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { newEntityId } from '@keeco/ids';

/** Apply only a reviewed, model-specific successful protocol plan. Existing
 * route semantics, priorities, providers, credentials and grants are preserved.
 */
export async function applyModelProtocolPlan(pool, plan, apply = false) {
  const db = await pool.connect();
  const receipt = { applied: apply, added: [], disabled: [] };
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('model-protocol-repair'))");
    const models = new Map([...plan.add, ...plan.disable].map((row) => [row.catalogId, row]));
    for (const row of models.values()) {
      const model = (
        await db.query(
          `SELECT m.*,p.status AS provider_status FROM models m JOIN model_providers p ON p.id=m.provider_id AND NOT p.deleted
         WHERE m.id=$1 AND m.tenant_id=$2 AND NOT m.deleted FOR UPDATE OF m,p`,
          [row.catalogId, row.tenantId]
        )
      ).rows[0];
      assert.ok(
        model && model.status === 'enabled' && model.provider_status === 'active',
        'Model/provider changed since audit'
      );
      if (row.providerId) assert.equal(model.provider_id, row.providerId);
      if (row.upstreamModelId) assert.equal(model.upstream_model_id, row.upstreamModelId);
      const routes = (
        await db.query(
          `SELECT id,route_kind AS kind,status,protocol,upstream_model_id AS "upstreamModelId"
         FROM model_routes WHERE model_catalog_id=$1 AND NOT deleted ORDER BY id FOR UPDATE`,
          [row.catalogId]
        )
      ).rows;
      assert.deepEqual(
        routes,
        [...row.expectedRoutes].sort((a, b) => a.id.localeCompare(b.id)),
        'Routes changed since audit'
      );
    }
    for (const row of plan.add) {
      assert.ok(
        [
          'openai.chat',
          'openai.responses',
          'anthropic.messages',
          'gemini.generate_content'
        ].includes(row.protocol)
      );
      assert.ok(
        ['first_content_delta', 'completed', 'json'].includes(row.observation),
        'Successful model-specific evidence required'
      );
      assert.ok(
        !row.expectedRoutes.some((r) => r.protocol === row.protocol),
        'Existing protocol must not be overwritten'
      );
      const id = newEntityId();
      if (apply) {
        await db.query(
          `INSERT INTO model_routes(id,tenant_id,model_catalog_id,provider_id,upstream_model_id,
           priority,weight,protocol_capabilities,protocol,status,route_kind,created_at,updated_at)
           SELECT $1,$2,$3,$4,$5,COALESCE(min(priority),100)-1,100,$6,$7,'enabled','manual',now(),now()
           FROM model_routes WHERE model_catalog_id=$3 AND NOT deleted`,
          [
            id,
            row.tenantId,
            row.catalogId,
            row.providerId,
            row.upstreamModelId,
            JSON.stringify({
              [row.protocol]: { streaming: true, evidence: 'model-specific-content-probe-20261013' }
            }),
            row.protocol
          ]
        );
      }
      receipt.added.push({
        id,
        modelId: row.modelId,
        catalogId: row.catalogId,
        protocol: row.protocol
      });
    }
    for (const row of plan.disable) {
      if (apply)
        await db.query("UPDATE models SET status='disabled',updated_at=now() WHERE id=$1", [
          row.catalogId
        ]);
      receipt.disabled.push({ catalogId: row.catalogId, modelId: row.modelId, reason: row.reason });
    }
    if (apply) {
      for (const tenantId of new Set([...models.values()].map((r) => r.tenantId)))
        await db.query(
          `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
         VALUES ($1,NULL,'service','maintenance:model-protocol-audit','model.protocol.repair','model_routes','',$2,now())`,
          [tenantId, JSON.stringify(receipt)]
        );
      await db.query('COMMIT');
    } else await db.query('ROLLBACK');
    return receipt;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { loadConfig } = await import('@keeco/config');
  const { createPool } = await import('@keeco/storage');
  const { readFile } = await import('node:fs/promises');
  const [configPath, planPath, mode] = process.argv.slice(2);
  assert.ok(configPath && planPath);
  assert.ok(!mode || mode === '--apply');
  const config = await loadConfig(configPath);
  const pool = createPool(config.database, () => {});
  try {
    console.log(
      JSON.stringify(
        await applyModelProtocolPlan(
          pool,
          JSON.parse(await readFile(planPath, 'utf8')),
          mode === '--apply'
        )
      )
    );
  } finally {
    await pool.end();
  }
}
