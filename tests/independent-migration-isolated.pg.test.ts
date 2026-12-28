import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';

const run = existsSync('.local/test-database.yaml') ? describe : describe.skip;
run('independent additive hotfix migration', () => {
  it('preserves pending branch migrations, checksum protection and sequential ordering', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Isolated test database required');
    const schema = `independent_migration_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const directory = await mkdtemp(join(tmpdir(), 'keeco-migration-'));
    try {
      await writeFile(
        join(directory, '0001_base.sql'),
        'CREATE TABLE base(id integer PRIMARY KEY);'
      );
      await migrate(pool, directory, schema);
      const hotfix =
        '-- keeco-independent-migration\nCREATE TABLE external_bindings(id integer PRIMARY KEY);';
      await writeFile(join(directory, '0004_hotfix.sql'), hotfix);
      expect(await migrate(pool, directory, schema)).toEqual(['0004_hotfix.sql']);
      await pool.query('INSERT INTO external_bindings VALUES (1)');
      await writeFile(
        join(directory, '0003_pending.sql'),
        'ALTER TABLE base ADD COLUMN label text;'
      );
      expect(await migrate(pool, directory, schema)).toEqual(['0003_pending.sql']);
      expect((await pool.query('SELECT id FROM external_bindings')).rows).toEqual([{ id: 1 }]);
      expect(await migrate(pool, directory, schema)).toEqual([]);
      await expect(migrate(pool, directory, schema, { throughVersion: '0003' })).rejects.toThrow(
        '新于请求的 throughVersion'
      );
      await writeFile(
        join(directory, '0002_retroactive.sql'),
        'CREATE TABLE forbidden(id integer);'
      );
      await expect(migrate(pool, directory, schema)).rejects.toThrow('不能插入历史迁移');
      await rm(join(directory, '0002_retroactive.sql'));
      await writeFile(join(directory, '0004_hotfix.sql'), `${hotfix}\n-- changed`);
      await expect(migrate(pool, directory, schema)).rejects.toThrow('不一致');
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await pool.end();
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});
