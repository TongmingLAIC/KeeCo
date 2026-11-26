import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { RepositorySubmissions } from '@keeco/repository-hosting';
import { dropTestSchema } from './helpers/bounded-test-database.js';
const endpoint = (connection: string) => {
  const url = new URL(connection);
  return `${['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? 'loopback' : url.hostname}:${url.port || 5432}${url.pathname}`;
};
const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;
suite('repository submissions in isolated PostgreSQL', () => {
  it('atomically admits one writer, restores receipts across owners and scopes reads to the current account and connection', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Independent test database required');
    for (const path of ['config/local.yaml', '.local/dev.yaml'])
      if (existsSync(path)) {
        const daily = await loadConfig(path);
        if (
          daily.database &&
          endpoint(daily.database.connectionString) === endpoint(config.database.connectionString)
        )
          throw Error('Shared daily database refused');
      }
    const schema = `repository_writes_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    let created = false;
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      created = true;
      await pool.query('CREATE TABLE identity_accounts(id text PRIMARY KEY)');
      const accountId = newEntityId();
      await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [accountId]);
      await pool.query(await readFile('migrations/0295_repository_pull_submissions.sql', 'utf8'));
      const authority = {
        tenantId: 'tenant',
        userId: 'user',
        accountId,
        connectionId: newEntityId(),
        lifetime: new AbortController().signal,
        revalidate: async () => {}
      };
      const request = {
        owner: 'owner',
        repo: 'app',
        head: 'feature',
        base: 'main',
        headCommit: 'a'.repeat(40),
        baseCommit: 'b'.repeat(40),
        title: '修复',
        body: '',
        draft: true,
        commandKey: 'same-command'
      };
      const first = new RepositorySubmissions(pool, 'postgres'),
        second = new RepositorySubmissions(pool, 'postgres');
      const results = await Promise.all([
        first.begin(authority, 'github', request),
        second.begin(authority, 'github', request)
      ]);
      expect(results.filter((result) => result.claimed)).toHaveLength(1);
      expect(results[0]!.record.id).toEqual(results[1]!.record.id);
      const record = { ...results[0]!.record, status: 'unknown' as const, message: '响应丢失' };
      await first.finish(authority, record);
      expect(await second.find(authority, 'github', request)).toEqual(record);
      expect(await second.list(authority, 'github', 'owner', 'app')).toEqual([record]);
      expect(
        await second.list({ ...authority, accountId: newEntityId() }, 'github', 'owner', 'app')
      ).toEqual([]);
      expect(
        await second.list({ ...authority, connectionId: newEntityId() }, 'github', 'owner', 'app')
      ).toEqual([]);
      expect(await second.list(authority, 'github', 'owner', 'another')).toEqual([]);
      await expect(
        second.begin(authority, 'github', { ...request, body: 'changed' })
      ).rejects.toMatchObject({ code: 'repository_command_changed' });
    } finally {
      if (created) await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
});
