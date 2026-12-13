import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, postgresIsolatedEngine } from '@keeco/storage';
import { SqlProviderStore, SqlWebSearchAudit } from '@keeco/websearch';

const descriptor = '.local/test-database.yaml';
const schema = `web_default_${newEntityId().replaceAll('-', '')}`;
const tenantId = newEntityId();
let pool: Pool | undefined;

describe.skipIf(!existsSync(descriptor))('WebSearch storage in an isolated database schema', () => {
  beforeAll(async () => {
    const config = await loadConfig(descriptor);
    if (!config.database) throw new Error('explicit test database required');
    pool = createPool({ ...config.database, schema, maxConnections: 2 }, () => undefined);
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query('CREATE TABLE identity_tenants (id text PRIMARY KEY)');
    await pool.query('CREATE TABLE identity_permissions (id text PRIMARY KEY, code text)');
    await pool.query('INSERT INTO identity_tenants VALUES ($1)', [tenantId]);
    await pool.query("INSERT INTO identity_permissions VALUES ('p', 'websearch.manage')");
    for (const file of [
      '0043_websearch.sql',
      '0190_websearch_bing.sql',
      '1050_retire_websearch_policies.sql'
    ])
      await pool.query(await readFile(`migrations/${file}`, 'utf8'));
  });
  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });

  it('keeps the credential-free providers and the audit ledger once tenant policies are retired', async () => {
    const engine = postgresIsolatedEngine(pool!);
    const store = new SqlProviderStore(engine);
    expect(await store.provider('bing')).toEqual({
      kind: 'bing',
      endpoint: 'https://cn.bing.com/search',
      enabled: true
    });
    expect(await store.provider('duckduckgo')).toMatchObject({ enabled: true });
    expect(
      (
        await pool!.query(
          "SELECT to_regclass('websearch_policies') AS policies, to_regclass('websearch_siem_outbox') AS outbox"
        )
      ).rows[0]
    ).toEqual({ policies: null, outbox: null });
    expect((await pool!.query('SELECT kind FROM websearch_providers ORDER BY kind')).rows).toEqual([
      { kind: 'bing' },
      { kind: 'duckduckgo' }
    ]);
    expect((await pool!.query('SELECT count(*)::int AS n FROM identity_permissions')).rows).toEqual(
      [{ n: 0 }]
    );
    await new SqlWebSearchAudit(engine).record({
      id: newEntityId(),
      tenantId,
      subject: { kind: 'user', id: 'user' },
      action: 'websearch.search.allowed',
      resourceId: 'user',
      at: new Date().toISOString(),
      payload: { status: 'succeeded' }
    });
    expect((await pool!.query('SELECT tenant_id, action FROM websearch_audit')).rows).toEqual([
      { tenant_id: tenantId, action: 'websearch.search.allowed' }
    ]);
  });
});
