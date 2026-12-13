import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

describe.skipIf(!existsSync('.local/test-database.yaml'))('CR02 actual process commit race', () => {
  it('a prepared loser cannot publish, retire the winner or alter the committed head', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('PostgreSQL required');
    const database = { ...config.database, schema: `cr02_${randomBytes(8).toString('hex')}` };
    const pool = createPool(database, () => {});
    const children: ChildProcess[] = [];
    const records = new Map<ChildProcess, Record<string, unknown>[]>();
    const child = () => {
      const process = fork(resolve('tests/fixtures/runtime-cr-repairs/control-worker.mjs'), [], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
      });
      children.push(process);
      records.set(process, []);
      process.on('message', (message) =>
        records.get(process)!.push(message as Record<string, unknown>)
      );
      return process;
    };
    const wait = async (process: ChildProcess, type: string) => {
      for (let attempt = 0; attempt < 400; attempt++) {
        const message = records.get(process)!.find((item) => item['type'] === type);
        if (message) return message;
        if (process.exitCode !== null)
          throw new Error(`Worker exited before ${type}: ${JSON.stringify(records.get(process))}`);
        await new Promise((done) => setTimeout(done, 10));
      }
      throw new Error(`Worker timed out before ${type}`);
    };
    try {
      await migrateTestSchema(pool, database.schema);
      await pool.query(
        `INSERT INTO plugin_packages(id,tenant_id,source_namespace,package_key,version,digest,kind,trust)
        VALUES ('pkg','t','keeco','widget','1.0.0',$1,'tool','trusted')`,
        ['sha256:' + 'a'.repeat(64)]
      );
      await pool.query(`INSERT INTO plugin_installations(id,tenant_id,package_id,scope_kind,scope_id,desired_state,observed_state,control_version,idempotency_key)
        VALUES ('install','t','pkg','tenant','t','enabled','active',1,'install')`);
      for (const revision of ['a', 'b'])
        await pool.query(
          `INSERT INTO plugin_configuration_revisions
        (id,installation_id,revision,asset_digest,compiler_version,layer_identities) VALUES ($1,'install',$1,$1,'fixture','[]')`,
          [revision]
        );
      const a = child();
      a.send({
        database,
        owner: 'process-a',
        version: 1,
        installationId: 'install',
        revisionId: 'a',
        publication: 'pub-a'
      });
      const preparedA = await wait(a, 'prepared');
      const b = child();
      b.send({
        database,
        owner: 'process-b',
        version: 2,
        installationId: 'install',
        revisionId: 'b',
        publication: 'pub-b'
      });
      const preparedB = await wait(b, 'prepared');
      expect(preparedA['pid']).not.toBe(preparedB['pid']);
      b.send({ type: 'commit' });
      await wait(b, 'done');
      a.send({ type: 'commit' });
      await wait(a, 'failed');
      expect(records.get(a)!.some((item) => item['type'] === 'switched')).toBe(false);
      expect(records.get(a)!.some((item) => item['type'] === 'released')).toBe(true);
      expect(
        (
          await pool.query(
            `SELECT id FROM plugin_configuration_revisions WHERE effective_at IS NOT NULL`
          )
        ).rows
      ).toEqual([{ id: 'b' }]);
      expect(
        (
          await pool.query(
            `SELECT owner_id,publication_id FROM plugin_instance_associations WHERE state = 'active'`
          )
        ).rows
      ).toEqual([{ owner_id: 'process-b', publication_id: 'pub-b' }]);
      const outcomes = (
        await pool.query(
          'SELECT operation_id,result_kind FROM plugin_management_operations ORDER BY operation_id'
        )
      ).rows;
      expect(outcomes).toEqual([
        { operation_id: 'process-a', result_kind: 'failed' },
        { operation_id: 'process-b', result_kind: 'applied' }
      ]);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
      await pool.query(`DROP SCHEMA IF EXISTS "${database.schema}" CASCADE`);
      await pool.end();
    }
  }, 30000);
});
