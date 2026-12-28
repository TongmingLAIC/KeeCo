import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { isEntityId } from '@keeco/ids';
import { createPool, migrate } from '@keeco/storage';

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

describePg('UUID v7 numeric-ID migration with retained rows', () => {
  let schemaName = '';
  let pool: Pool | null = null;

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `uuid_rows_${randomBytes(5).toString('hex')}`;
    pool = createPool({ ...fileConfig.database, schema: schemaName, maxConnections: 2 }, () => {});
    try {
      await expect(
        migrate(pool, resolve('migrations'), schemaName, { throughVersion: '011x' })
      ).rejects.toThrow('迁移 throughVersion 必须指向已存在的四位版本号');
      await expect(
        migrate(pool, resolve('migrations'), schemaName, { throughVersion: '9999' })
      ).rejects.toThrow('迁移 throughVersion 必须指向已存在的四位版本号');
      await migrate(pool, resolve('migrations'), schemaName, { throughVersion: '0109' });
      expect(
        await migrate(pool, resolve('migrations'), schemaName, { throughVersion: '0112' })
      ).toEqual([
        '0110_uuid_v7_account_provisioning.sql',
        '0111_collaboration_initial_request_ids.sql',
        '0112_uuid_v7_short_id_constraints.sql'
      ]);
      await expect(
        migrate(pool, resolve('migrations'), schemaName, { throughVersion: '0111' })
      ).rejects.toThrow('新于请求的 throughVersion');
      await pool.query(
        `INSERT INTO usage_outbox (event, attempts, last_error)
         VALUES ('{"requestId":"preserve-me"}', 2, 'temporary outage')`
      );
      await pool.query(
        `INSERT INTO agent_outbox (run_id, call_id, generation)
         VALUES ('old-run', 'old-call', 3)`
      );
      await pool.query(
        `INSERT INTO identity_audit_log
           (tenant_id, actor_user_id, action, resource_type, resource_id, created_at)
         VALUES ('tenant', 'actor', 'test.action', 'test', 'resource', now())`
      );
      await pool.query(
        `INSERT INTO capability_conversion_audit_log
           (tenant_id, actor_user_id, action, resource_id)
         VALUES ('tenant', 'actor', 'conversion.job.create', 'resource')`
      );
      await pool.query(
        `INSERT INTO branding_audit_log
           (actor_user_id, action, resource_type, resource_id)
         VALUES ('actor', 'branding.profile.update', 'platform_branding', 'resource')`
      );
      await pool.query(
        `INSERT INTO tags_audit_log (actor_user_id, action, resource_id)
         VALUES ('actor', 'tag.create', 'resource')`
      );
      await expect(migrate(pool, resolve('migrations'), schemaName)).rejects.toThrow(
        'UUID v7 数据重写需要'
      );
      await migrate(pool, resolve('migrations'), schemaName, {
        allowUuidV7DataRewrite: true,
        allowRuntimeIdentityRename: true
      });
    } catch (error) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
      await pool.end().catch(() => undefined);
      pool = null;
      throw error;
    }
  }, 180_000);

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
    await pool.end();
  }, 60_000);

  it('remints all six row IDs and keeps their aliases and contents', async () => {
    for (const table of [
      'usage_outbox',
      'agent_outbox',
      'identity_audit_log',
      'capability_conversion_audit_log',
      'branding_audit_log',
      'tags_audit_log'
    ]) {
      const result = await pool!.query<{ id: string; old_id: string; new_id: string }>(
        `SELECT t.id, a.old_id, a.new_id FROM ${table} t
         JOIN keeco_legacy_numeric_id_aliases a
           ON a.entity_table=$1 AND a.new_id=t.id`,
        [table]
      );
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]?.old_id).toBe('1');
      expect(isEntityId(result.rows[0]?.id)).toBe(true);
      expect(result.rows[0]?.new_id).toBe(result.rows[0]?.id);
    }
    const usage = await pool!.query<{ attempts: number; last_error: string; request_id: string }>(
      `SELECT attempts, last_error, event->>'requestId' AS request_id FROM usage_outbox`
    );
    expect(usage.rows[0]).toEqual({
      attempts: 2,
      last_error: 'temporary outage',
      request_id: 'preserve-me'
    });
    const inserted = await pool!.query<{ id: string }>(
      `INSERT INTO usage_outbox (event) VALUES ('{}') RETURNING id`
    );
    expect(isEntityId(inserted.rows[0]?.id)).toBe(true);
  });
});
