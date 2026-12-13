import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'discards obsolete memory data and tables without migrating it or deleting identities',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    const schema = `memory_migration_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database!, schema }, () => {});
    const directory = await mkdtemp(join(tmpdir(), 'keeco-memory-migration-'));
    try {
      for (const file of await readdir('migrations'))
        if (/^\d{4}_.*\.sql$/.test(file) && file.slice(0, 4) <= '0215')
          await cp(join('migrations', file), join(directory, file));
      await migrate(pool, directory, schema);
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind) VALUES('personal','Personal','personal'),('enterprise','Enterprise','organization')"
      );
      const publicText = '  原文\n' + '完整😀'.repeat(10000);
      const privateText = '私密内容，不得自动启用';
      for (const [id, tenant] of [
        ['owner', 'personal'],
        ['employee', 'enterprise']
      ])
        await pool.query(
          `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,memory,created_at,updated_at)
       VALUES($1,$2,$1||'@test.local',$1,'active','[]','x',$3,now(),now())`,
          [id, tenant, { text: publicText, private: privateText, revision: 7 }]
        );
      await pool.query(
        "UPDATE identity_accounts SET authentication_mode='account' WHERE id=(SELECT account_id FROM identity_account_memberships WHERE user_id='owner')"
      );
      const account = (
        await pool.query(
          "SELECT account_id FROM identity_account_memberships WHERE user_id='owner'"
        )
      ).rows[0].account_id;
      await pool.query("UPDATE identity_tenants SET memory=$1 WHERE id='enterprise'", [
        { text: '企业原文', revision: 2 }
      ]);
      await pool.query(
        "INSERT INTO agents(id,tenant_id,name,created_by,updated_by,memory) VALUES('agent','enterprise','助手','employee','employee',$1)",
        [{ text: '智能体原文', revision: 3 }]
      );
      const old = {
        id: 'old-preference',
        ownerId: account,
        namespace: 'personal',
        kind: 'preference',
        status: 'active'
      };
      await pool.query(
        'INSERT INTO memory_record_heads(owner_account_id,id,revision,data) VALUES($1,$2,1,$3)',
        [account, old.id, old]
      );
      await migrateTestSchema(pool, schema);
      expect((await pool.query('SELECT id FROM memory_records')).rows).toEqual([]);
      for (const table of [
        'memory_record_heads',
        'memory_experience_heads',
        'memory_catalog_records',
        'memory_workbench_items',
        'memory_stores',
        'memory_document_views',
        'memory_scope_cutovers'
      ]) {
        expect(
          (await pool.query('SELECT to_regclass($1) AS relation', [table])).rows[0].relation
        ).toBeNull();
      }
      expect(
        (
          await pool.query(
            "SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=ANY($2) AND column_name='memory'",
            [schema, ['identity_users', 'identity_tenants', 'agents']]
          )
        ).rows
      ).toEqual([]);
      expect((await pool.query('SELECT id FROM identity_users ORDER BY id')).rows).toEqual([
        { id: 'employee' },
        { id: 'owner' }
      ]);
      expect((await pool.query('SELECT id FROM agents')).rows).toEqual([{ id: 'agent' }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  30000
);
