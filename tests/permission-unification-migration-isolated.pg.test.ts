import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { createPool } from '@keeco/storage';
import {
  loadIndependentTestDatabase,
  testDatabaseConfigPath,
  boundedTestDatabase,
  dropTestSchema
} from './helpers/bounded-test-database.js';

it.skipIf(!existsSync(testDatabaseConfigPath))(
  'migrates grants to the existing native executors without changing history or covering future/external executors',
  async () => {
    const testDatabase = await loadIndependentTestDatabase();
    const schema = `permission_${newEntityId().replaceAll('-', '')}`;
    const pool = createPool(boundedTestDatabase(testDatabase, schema), () => {});
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(
        (await readFile('migrations/0112_uuid_v7_short_id_constraints.sql', 'utf8')).split(
          'ALTER TABLE'
        )[0]!
      );
      await pool.query(`CREATE TABLE identity_accounts(id text PRIMARY KEY);
      CREATE TABLE identity_account_memberships(account_id text,user_id text,tenant_id text,status text);
      CREATE TABLE agent_installations(id text PRIMARY KEY,agent_id text,tenant_id text,status text);
      CREATE TABLE agent_runs(id text PRIMARY KEY);
      CREATE TABLE capability_enterprise_policies(tenant_id text,capability text);`);
      for (const name of [
        '0271_account_capability_settings',
        '0272_account_capability_authorization_scope',
        '0322_capability_setting_modes'
      ])
        await pool.query(await readFile(`migrations/${name}.sql`, 'utf8'));
      const account = newEntityId(),
        tenant = newEntityId(),
        user = newEntityId(),
        agent = newEntityId(),
        installation = newEntityId();
      await pool.query('INSERT INTO identity_accounts VALUES($1)', [account]);
      await pool.query("INSERT INTO identity_account_memberships VALUES($1,$2,$3,'linked')", [
        account,
        user,
        tenant
      ]);
      await pool.query("INSERT INTO agent_installations VALUES($1,$2,$3,'installed')", [
        installation,
        agent,
        tenant
      ]);
      await pool.query(
        `INSERT INTO account_capability_settings(account_id,capability,enabled,revision,authorization_scope,mode)
      VALUES($1,'files.read',true,7,$2,'allow'),($1,'files.write',false,9,NULL,'ask')`,
        [account, { contextIds: [user] }]
      );
      await pool.query(
        `INSERT INTO account_capability_setting_events(id,account_id,capability,enabled,revision,mode)
      VALUES($1,$2,'files.write',false,9,'ask')`,
        [newEntityId(), account]
      );
      const original = (
        await pool.query('SELECT * FROM account_capability_settings ORDER BY capability')
      ).rows;
      for (const name of [
        '0324_executor_capability_permissions',
        '0325_capability_run_refusals',
        '0326_capability_authorization_records',
        '0327_capability_mandatory_confirmation',
        '0329_capability_permission_decisions'
      ])
        await pool.query(await readFile(`migrations/${name}.sql`, 'utf8'));
      expect(
        (await pool.query('SELECT * FROM legacy_account_capability_settings ORDER BY capability'))
          .rows
      ).toEqual(original);
      const rows = (
        await pool.query(
          'SELECT executor_key,capability,mode,revision FROM account_capability_settings ORDER BY executor_key,capability'
        )
      ).rows;
      expect(rows).toHaveLength(4);
      for (const executor of ['builtin:assistant', `agent:${agent}:${installation}`]) {
        expect(rows).toContainEqual({
          executor_key: executor,
          capability: 'files.read',
          mode: 'allow',
          revision: 7
        });
        expect(rows).toContainEqual({
          executor_key: executor,
          capability: 'files.write',
          mode: 'unset',
          revision: 9
        });
      }
      await pool.query("INSERT INTO agent_installations VALUES($1,$2,$3,'installed')", [
        newEntityId(),
        newEntityId(),
        tenant
      ]);
      expect(
        (await pool.query('SELECT count(*)::int AS n FROM account_capability_settings')).rows[0].n
      ).toBe(4);
      expect(
        (await pool.query('SELECT mode,executor_key FROM account_capability_setting_events')).rows
      ).toEqual([{ mode: 'ask', executor_key: 'account:agents' }]);
      expect(rows.some((row) => row.executor_key.startsWith('external:'))).toBe(false);
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  30000
);
